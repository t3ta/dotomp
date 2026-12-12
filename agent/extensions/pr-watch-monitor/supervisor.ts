import { spawn, type ChildProcess } from "node:child_process";

import type { WatchRequest } from "./launcher";
import { pollerArguments } from "./launcher";

// One long-lived poller, supervised. The poller itself is the shared skill's script: it owns the
// polling, the classification evidence, the review request and every GitHub call. This file owns
// nothing but the process and its output -- start it, read its stdout a line at a time, hand the
// lines to the session, and make sure it dies when it should.
//
// The one thing this file will not do is pretend. A buffer that fills is reported and the watch
// stops; an observed exit is reported with its code or signal, while a grace-deadline finalization
// after SIGKILL says that no exit was observed rather than inventing one; a stop kills the process
// group this supervisor started and nothing else.

export type NoticeLevel = "info" | "warning" | "error";

export type MonitorLimits = {
	/** Lines held between deliveries before the buffer is declared overflowed. */
	maxBufferedLines: number;
	/** Bytes of stdout held between deliveries before the same. */
	maxBufferedBytes: number;
	/** Lines handed to the session in one delivery. */
	maxBatchLines: number;
	/** How long a partial batch waits for more lines before it goes out. */
	batchWindowMs: number;
	/** Bytes of stderr kept for the exit notice. The NEWEST are kept: a crash says why on its way out. */
	maxStderrBytes: number;
	/** How long a stop waits after SIGTERM before SIGKILL. */
	killGraceMs: number;
};

export const DEFAULT_LIMITS: MonitorLimits = {
	// The poller emits one line per event and a heartbeat every 300s, so a hundred lines held at
	// once already means delivery has stopped working, not that the PR is busy.
	maxBufferedLines: 100,
	maxBufferedBytes: 256 * 1024,
	maxBatchLines: 20,
	batchWindowMs: 250,
	maxStderrBytes: 8 * 1024,
	// OMP bounds session_shutdown handlers at two seconds. Keep enough time for a cooperative
	// poller to handle SIGTERM while leaving room for the final report before that host deadline.
	killGraceMs: 1_000,
};

export type MonitorEventSink = {
	/** Deliver a batch of poller output lines to the session. */
	deliver(lines: string[]): void;
	/** Tell the user something about the watch itself, not about the PR. */
	notify(message: string, level?: NoticeLevel): void;
};

export type MonitorStatus = {
	running: boolean;
	pr?: number;
	cwd?: string;
	since?: string;
	pid?: number;
	startedAt?: string;
	launcher?: string;
	/** Lines handed to the session by the current watch, or the immediately previous watch before a new start resets it. */
	delivered: number;
	/** Lines read but not yet delivered. */
	pending: number;
	/** Last line from the current watch, or the immediately previous watch before a new start resets it. */
	lastLine?: string;
	/** How the previous run ended, once one has. */
	lastExit?: string;
	/** The buffer filled and the watch stopped itself; output after that point was never read. */
	overflowed: boolean;
};

type StartResult = { ok: true; pid: number | undefined } | { ok: false; reason: string };

export type ProcessGroupOps = {
	exists(pid: number): boolean;
	signal(pid: number, signal: "SIGTERM" | "SIGKILL"): void;
};

const REAL_PROCESS_GROUP_OPS: ProcessGroupOps = {
	exists(pid) {
		try {
			process.kill(-pid, 0);
			return true;
		} catch {
			return false;
		}
	},
	signal(pid, signal) {
		process.kill(-pid, signal);
	},
};

type Run = {
	child: ChildProcess;
	request: WatchRequest;
	launcher: string;
	startedAt: string;
	/** Stderr belongs to this run; a descendant may emit it after the leader's exit. */
	stderrTail: string;
	/** A stop this supervisor asked for: its exit is expected and reported as such. */
	stopping: boolean;
	stopWaiters: ((outcome: string) => void)[];
	batchTimer: ReturnType<typeof setTimeout> | undefined;
	graceTimer: ReturnType<typeof setTimeout> | undefined;
	/** Bounds the wait for stdout to close after the leader exits. */
	drainTimer: ReturnType<typeof setTimeout> | undefined;
	/** finalize() has run for this run; every later exit/close/error for it is ignored. */
	finished: boolean;
	/** What ended the leader, recorded on "exit" and used when "close" arrives with less. */
	exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
	/** The group to escalate against, kept AFTER the leader exits: a descendant that ignored
	 *  SIGTERM keeps the group alive, and the group is what a stop has to end. */
	groupPid: number | undefined;
	escalated: boolean;
	/** SIGKILL was accepted for the saved process group; this does not prove which members ran. */
	groupKillSent: boolean;
	/** Set when the buffer overflowed: further stdout is dropped rather than held. */
	discarding: boolean;
	/** A leader ended unexpectedly and its process group is being drained before finalization. */
	cleanupRequested: boolean;
};

export class PollerSupervisor {
	private run: Run | undefined;
	private partial = "";
	private buffered: string[] = [];
	private bufferedBytes = 0;
	private deliveredCount = 0;
	private lastLine: string | undefined;
	private lastExit: string | undefined;
	private overflowed = false;

	constructor(
		private readonly sink: MonitorEventSink,
		private readonly limits: MonitorLimits = DEFAULT_LIMITS,
		private readonly processGroup: ProcessGroupOps = REAL_PROCESS_GROUP_OPS,
	) {}

	isRunning(): boolean {
		return this.run !== undefined;
	}

	status(): MonitorStatus {
		const run = this.run;
		return {
			running: run !== undefined,
			...(run === undefined
				? {}
				: {
						pr: run.request.pr,
						cwd: run.request.cwd,
						...(run.request.since === undefined ? {} : { since: run.request.since }),
						...(run.child.pid === undefined ? {} : { pid: run.child.pid }),
						startedAt: run.startedAt,
						launcher: run.launcher,
					}),
			delivered: this.deliveredCount,
			pending: this.buffered.length,
			...(this.lastLine === undefined ? {} : { lastLine: this.lastLine }),
			...(this.lastExit === undefined ? {} : { lastExit: this.lastExit }),
			overflowed: this.overflowed,
		};
	}

	// A single watch. Starting a second one is refused rather than queued: this adapter exists to
	// run ONE poller, and two of them on the same PR would poll GitHub twice and notify twice
	// (the poller keeps no shared state, by its own design).
	async start(launcher: string, request: WatchRequest): Promise<StartResult> {
		if (this.run !== undefined) {
			return { ok: false, reason: `a watch is already running for PR #${this.run.request.pr}; stop it first` };
		}
		this.partial = "";
		this.buffered = [];
		this.bufferedBytes = 0;
		this.deliveredCount = 0;
		this.lastLine = undefined;
		this.overflowed = false;
		let child: ChildProcess;
		try {
			// detached so the child leads its own process group: the poller starts subprocesses of
			// its own (gh, and pr_status_check.py), and killing the leader alone would leave them.
			child = spawn(launcher, pollerArguments(request), {
				cwd: request.cwd,
				detached: true,
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch (error) {
			return { ok: false, reason: `the poller could not be started: ${error instanceof Error ? error.message : String(error)}` };
		}
		const run: Run = {
			child,
			request,
			launcher,
			startedAt: new Date().toISOString(),
			stderrTail: "",
			stopping: false,
			stopWaiters: [],
			batchTimer: undefined,
			graceTimer: undefined,
			drainTimer: undefined,
			finished: false,
			exited: undefined,
			groupPid: child.pid,
			escalated: false,
			groupKillSent: false,
			discarding: false,
			cleanupRequested: false,
		};
		this.run = run;
		let didSpawn = false;
		const spawned = new Promise<StartResult>(resolve => {
			child.once("spawn", () => {
				didSpawn = true;
				resolve({ ok: true, pid: child.pid });
			});
			child.once("error", error => {
				if (!didSpawn) {
					resolve({ ok: false, reason: `the poller could not be started: ${error.message}` });
				}
			});
		});
		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => this.absorb(run, chunk));
		child.stderr?.setEncoding("utf8");
		child.stderr?.on("data", (chunk: string) => this.absorbStderr(run, chunk));
		child.on("error", error => {
			if (run.finished || (this.run !== undefined && this.run !== run)) return;
			this.sink.notify(`pr-watch monitor: the poller for PR #${run.request.pr} reported an error: ${error.message}`, "error");
			// A spawn that never produced a process -- a missing cwd, a launcher that vanished
			// between the resolve and the spawn -- emits "error" and nothing else. Without this the
			// run would stay set forever: status would report a watch that does not exist, every
			// later start would be refused as a duplicate, and stop() would wait for an exit that
			// cannot arrive. An error from a child that DID start is left to its own exit.
			if (run.child.pid === undefined) this.finalize(run, null, null, "the poller never started");
		});
		child.on("exit", (code, signal) => {
			if (run.finished || this.run !== run) return;
			run.exited = { code, signal };
			// Not final yet. "exit" can arrive while stdout is still draining -- a descendant that
			// inherited the pipe writes after the leader is gone -- and finalizing here would drop
			// those lines, or worse hand them to whatever run started next. Wait for "close", but
			// not forever: a descendant holding the pipe open would otherwise keep this run alive
			// indefinitely, so the same grace a stop uses bounds the wait.
			if (run.drainTimer !== undefined) clearTimeout(run.drainTimer);
			run.drainTimer = setTimeout(() => this.finishAfterLeader(run, code, signal), this.limits.killGraceMs);
			run.drainTimer.unref?.();
		});
		// Both the process and its stdio are done: everything the run will ever produce has been read.
		child.on("close", (code, signal) => this.finishAfterLeader(run, run.exited?.code ?? code, run.exited?.signal ?? signal));
		return await spawned;
	}

	// Whatever ended the process, said plainly. The poller documents 0 for a reached timeout and 1
	// for an exhausted rate limit, but those are its intentions, not the set of ways a process can
	// end: a segfault, an OOM kill and a stray SIGHUP all end it too, and mapping them onto the
	// documented pair is how a dead watch gets reported as a finished one.
	//
	// Once the leader has ended, close (or the bounded drain deadline) comes here. An unrequested
	// leader exit still owns the process group: descendants may have closed the inherited stdio and
	// would otherwise keep running after the adapter reports a dead watch. Ask that group to end and
	// let the grace timer do the escalation. An explicit stop follows the same timer path, so close
	// never turns a cooperative SIGTERM into an early SIGKILL.
	private finishAfterLeader(run: Run, code: number | null, signal: NodeJS.Signals | null): void {
		if (run.finished || run.cleanupRequested || this.run !== run) return;
		if (run.stopping) {
			if (!this.groupExists(run)) this.finalize(run, code, signal);
			return;
		}
		if (run.drainTimer !== undefined) {
			clearTimeout(run.drainTimer);
			run.drainTimer = undefined;
		}
		if (!this.groupExists(run)) {
			this.finalize(run, code, signal);
			return;
		}

		run.cleanupRequested = true;
		this.signal(run, "SIGTERM");
		run.graceTimer = setTimeout(() => {
			if (run.finished || this.run !== run) return;
			this.finishAtGrace(run, run.exited?.code ?? code, run.exited?.signal ?? signal);
		}, this.limits.killGraceMs);
		run.graceTimer.unref?.();
	}

	// Runs once per run, from the cleanup deadline or a pre-spawn error. It delivers whatever is
	// still buffered -- an exit is not a reason to drop lines that were already read. Process-group
	// escalation is deliberately outside this method: both an unexpected leader exit and an explicit
	// stop must preserve the TERM grace period before this final report is made.
	private finalize(run: Run, code: number | null, signal: NodeJS.Signals | null, why?: string): void {
		if (run.finished) return;
		if (this.run !== run) {
			run.finished = true;
			return;
		}
		run.finished = true;
		if (run.drainTimer !== undefined) clearTimeout(run.drainTimer);
		if (run.batchTimer !== undefined) clearTimeout(run.batchTimer);
		this.flush(true, run);
		this.run = undefined;
		const ending = why ?? (signal !== null ? `signal ${signal}` : code === null ? "no observed exit" : `exit code ${code}`);
		const stderr = run.stderrTail.trim();
		const detail = stderr.length > 0 ? ` Its last stderr was: ${stderr}` : "";
		this.lastExit = `${ending}${run.stopping ? " (stopped by request)" : ""}`;
		if (run.stopping) {
			// Report the signal operation, not a claim about which process entries it affected.
			const killSent = run.groupKillSent;
			const note = killSent ? " SIGKILL was sent to the process group after the SIGTERM grace period." : "";
			this.lastExit += killSent ? " (group SIGKILL sent)" : "";
			for (const waiter of run.stopWaiters.splice(0)) waiter(`the poller ended with ${ending}${killSent ? "; SIGKILL was sent to its process group" : ""}`);
			this.sink.notify(`pr-watch monitor: the watch on PR #${run.request.pr} stopped (${ending}).${note}${detail}`);
			return;
		}
		// Not asked for: even a zero exit is worth saying, because the watch is over and nothing
		// else will announce that.
		const cleanup = run.cleanupRequested && run.groupKillSent ? " SIGKILL was sent to the remaining process group after the SIGTERM grace period." : "";
		this.lastExit += cleanup.length > 0 ? " (remaining group SIGKILL sent)" : "";
		this.sink.notify(
			`pr-watch monitor: the poller for PR #${run.request.pr} ended on its own with ${ending}; the watch is no longer running.${cleanup}${detail}`,
			signal !== null || (code !== null && code !== 0) ? "error" : "warning",
		);
	}

	// Send SIGKILL to the saved group after the grace period, independent of whether the leader has
	// exited or this.run still points at it. A successful signal call records only that SIGKILL was
	// sent; it does not establish that a particular descendant was executing or was killed.
	private escalate(run: Run): boolean {
		if (run.escalated) return false;
		run.escalated = true;
		if (run.graceTimer !== undefined) clearTimeout(run.graceTimer);
		const pid = run.groupPid;
		if (pid === undefined) return false;
		try {
			this.processGroup.signal(pid, "SIGKILL");
		} catch {
			return false;
		}
		run.groupKillSent = true;
		return true;
	}

	private groupExists(run: Run): boolean {
		const pid = run.groupPid;
		if (pid === undefined) return false;
		return this.processGroup.exists(pid);
	}

	private finishAtGrace(run: Run, code: number | null, signal: NodeJS.Signals | null): void {
		if (run.finished || this.run !== run) return;
		// A leader can be reaped while the run waits for its descendants. If the original group is
		// gone by the deadline, do not send the saved numeric PGID a signal that could reach a later
		// group reusing that number. The probe and signal are not atomic; that residual TOCTOU is
		// outside this small adapter's guarantee. If SIGKILL is sent here before exit/close reports
		// an outcome, finalize records that no exit was observed rather than naming a code or signal.
		if (!this.groupExists(run)) {
			this.finalize(run, code, signal);
			return;
		}
		this.escalate(run);
		this.finalize(run, code, signal);
	}

	private absorbStderr(run: Run, chunk: string): void {
		if (run.finished || this.run !== run) return;
		run.stderrTail = (run.stderrTail + chunk).slice(-this.limits.maxStderrBytes);
	}

	private absorb(run: Run, chunk: string): void {
		// Only the run that is current, and only while it is still accepting. After an overflow the
		// buffer is closed for good: holding more would trade a bounded problem for an unbounded one,
		// and the notice has already told the user that output from here on is not being read.
		if (this.run !== run || run.discarding) return;
		this.partial += chunk;
		let newline = this.partial.indexOf("\n");
		while (newline !== -1) {
			const line = this.partial.slice(0, newline).replace(/\r$/, "");
			this.partial = this.partial.slice(newline + 1);
			if (line.trim().length > 0) this.enqueue(run, line);
			if (this.run === undefined) return;
			newline = this.partial.indexOf("\n");
		}
		// A line with no newline yet is not an event. It is still counted, because a poller
		// emitting one enormous unterminated line is exactly the case an unbounded buffer loses to.
		if (Buffer.byteLength(this.partial) > this.limits.maxBufferedBytes) this.overflow("a single line exceeded the buffer");
	}

	private enqueue(run: Run, line: string): void {
		this.buffered.push(line);
		this.bufferedBytes += Buffer.byteLength(line) + 1;
		this.lastLine = line;
		if (this.buffered.length > this.limits.maxBufferedLines || this.bufferedBytes > this.limits.maxBufferedBytes) {
			this.overflow(`${this.buffered.length} lines were waiting to be delivered`);
			return;
		}
		if (run.batchTimer === undefined) {
			run.batchTimer = setTimeout(() => {
				run.batchTimer = undefined;
				if (run.finished || this.run !== run) return;
				this.flush(false, run);
			}, this.limits.batchWindowMs);
		}
	}

	// The buffer filled, which means delivery stopped keeping up with the poller. Holding more
	// would trade a bounded problem for an unbounded one, and dropping lines quietly would make
	// the watch look healthy while it was missing events. So: hand over everything already read,
	// say that the watch is ending and that output after this point was never read at all, and
	// stop. Resuming is a fresh start from a current snapshot -- the poller keeps its cursors in
	// memory, so a restart cannot replay what this run did not deliver.
	private overflow(detail: string): void {
		if (this.overflowed) return;
		this.overflowed = true;
		const run = this.run;
		const pr = run?.request.pr;
		if (run !== undefined) {
			// Closed to further output BEFORE the flush, so lines arriving during it are dropped
			// rather than appended behind the ones being handed over. Pausing the stream as well
			// stops the work at its source instead of reading and discarding.
			run.discarding = true;
			run.child.stdout?.pause();
		}
		this.partial = "";
		this.flush(true, run);
		this.sink.notify(
			`pr-watch monitor: the event buffer for PR #${pr ?? "?"} overflowed (${detail}). The watch is stopping and output produced after this point was NOT read. ` +
				`Take a fresh snapshot and start a new watch with a current --since; the poller holds its cursors in memory, so restarting cannot replay what was missed.`,
			"error",
		);
		void this.stop("the event buffer overflowed");
	}

	private flush(all: boolean, run: Run | undefined = this.run): void {
		if (run?.batchTimer !== undefined) {
			clearTimeout(run.batchTimer);
			run.batchTimer = undefined;
		}
		while (this.buffered.length > 0) {
			const batch = this.buffered.splice(0, this.limits.maxBatchLines);
			this.deliveredCount += batch.length;
			this.sink.deliver(batch);
			if (!all) break;
		}
		this.bufferedBytes = this.buffered.reduce((total, line) => total + Buffer.byteLength(line) + 1, 0);
		if (!all && this.buffered.length > 0 && run !== undefined && run.batchTimer === undefined) {
			run.batchTimer = setTimeout(() => {
				run.batchTimer = undefined;
				if (run.finished || this.run !== run) return;
				this.flush(false, run);
			}, this.limits.batchWindowMs);
		}
	}

	// Stops the process THIS supervisor started, and its group, and nothing else. The pid is the
	// one spawn returned; the negative pid addresses the group the `detached` spawn created, which
	// is where the poller's own gh and python children live. SIGTERM first so the poller can end
	// its own subprocesses, SIGKILL after the grace period for the case where it cannot.
	async stop(reason: string): Promise<string> {
		const run = this.run;
		if (run === undefined) return "no watch is running";
		if (run.stopping) return await new Promise<string>(resolve => run.stopWaiters.push(resolve));
		run.stopping = true;
		const outcome = new Promise<string>(resolve => run.stopWaiters.push(resolve));
		const pid = run.groupPid;
		if (!this.groupExists(run)) {
			this.finalize(run, run.exited?.code ?? null, run.exited?.signal ?? null);
			return await outcome;
		}
		this.signal(run, "SIGTERM");
		run.graceTimer = setTimeout(() => {
			if (run.finished || this.run !== run) return;
			// Still here after the grace period: the group goes the hard way only if it is still
			// present. A missing group must not turn a recycled numeric PGID into a target.
			this.finishAtGrace(run, run.exited?.code ?? null, run.exited?.signal ?? null);
		}, this.limits.killGraceMs);
		// Unref'd so a pending grace timer never keeps the host process alive on its way out.
		run.graceTimer.unref?.();
		this.sink.notify(`pr-watch monitor: stopping the watch on PR #${run.request.pr} (${reason})${pid === undefined ? "" : `, pid ${pid}`}.`);
		return await outcome;
	}

	private signal(run: Run, signal: "SIGTERM" | "SIGKILL"): void {
		const pid = run.groupPid;
		if (pid === undefined) return;
		try {
			// The group first: the poller's gh and python children are in it, and killing the
			// launcher alone would orphan them.
			this.processGroup.signal(pid, signal);
		} catch {
			// No group (or already gone): the direct child at least.
			try {
				run.child.kill(signal);
			} catch {
				// Already reaped.
			}
		}
	}
}
