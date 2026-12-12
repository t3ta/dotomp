import { expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DEFAULT_LIMITS, PollerSupervisor, type MonitorLimits, type NoticeLevel, type ProcessGroupOps } from "./supervisor";

// Every test here spawns a real child. Under process-creation load the interval between the
// spawn event and the child's first output was measured at 0.9-2.2s with a tail past 3s (#130),
// so bun's default 5s test timeout is within reach of any test in this file, not just the slow
// ones. A hang is still caught, three times later. Tests that nominally run for seconds set
// their own, larger budget below.
setDefaultTimeout(15_000);

// The poller is a real child process here, not a stand-in object. A fake that resolved promises
// on demand would pass every test in this file while the thing it stands for -- an OS process
// with its own children, its own buffering and its own way of dying -- behaved differently. So
// each test writes a small script, spawns it through the supervisor exactly as production does,
// and waits for what actually happens.

type Recorded = { batches: string[][]; notices: [string, NoticeLevel | undefined][] };

function sink(): { recorded: Recorded; deliver: (lines: string[]) => void; notify: (message: string, level?: NoticeLevel) => void } {
	const recorded: Recorded = { batches: [], notices: [] };
	return {
		recorded,
		deliver: lines => recorded.batches.push(lines),
		notify: (message, level) => recorded.notices.push([message, level]),
	};
}

const workspace = () => realpathSync(mkdtempSync(join(tmpdir(), "pr-watch-monitor-run-")));

async function script(dir: string, body: string): Promise<string> {
	const path = join(dir, "fake-poller.sh");
	await writeFile(path, `#!/usr/bin/env bash\n${body}`);
	await chmod(path, 0o755);
	return path;
}

async function waitFor(label: string, predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise(resolve => setTimeout(resolve, 10));
	}
	throw new Error(`timed out waiting for ${label}`);
}

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		// A detached grandchild can be reparented to init and remain as a zombie after SIGKILL.
		// kill(pid, 0) still succeeds for that entry, but it is no longer an executing process.
		// Read the state for the saved PID on every platform rather than assuming Linux's /proc.
		if (process.platform === "linux") {
			const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
			const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
			if (state === "Z") return false;
		} else {
			const state = execFileSync("ps", ["-o", "state=", "-p", String(pid)], { encoding: "utf8" }).trim();
			if (state.startsWith("Z")) return false;
		}
		return true;
	} catch {
		return false;
	}
};

const fast = (overrides: Partial<MonitorLimits> = {}): MonitorLimits => ({ ...DEFAULT_LIMITS, batchWindowMs: 20, killGraceMs: 500, ...overrides });

const lines = (recorded: Recorded): string[] => recorded.batches.flat();

function processGroupControl(results: boolean[]): {
	readonly ops: ProcessGroupOps;
	readonly probes: boolean[];
	readonly signals: { pid: number; signal: "SIGTERM" | "SIGKILL" }[];
} {
	let probeIndex = 0;
	const probes: boolean[] = [];
	const signals: { pid: number; signal: "SIGTERM" | "SIGKILL" }[] = [];
	return {
		probes,
		signals,
		ops: {
			exists: () => {
				const result = results[Math.min(probeIndex++, results.length - 1)] ?? false;
				probes.push(result);
				return result;
			},
			signal: (pid, signal) => signals.push({ pid, signal }),
		},
	};
}

test("a watch delivers the poller's stdout lines and reports its own state", async () => {
	const dir = workspace();
	const launcher = await script(dir, 'for n in 1 2 3 4 5; do echo "[head] line-$n"; done\nsleep 30\n');
	const { recorded, ...handlers } = sink();
	const supervisor = new PollerSupervisor(handlers, fast());
	try {
		const started = await supervisor.start(launcher, { cwd: dir, pr: 42 });
		expect(started.ok).toBe(true);
		await waitFor("five lines", () => lines(recorded).length >= 5);
		expect(lines(recorded)).toEqual(["[head] line-1", "[head] line-2", "[head] line-3", "[head] line-4", "[head] line-5"]);

		const status = supervisor.status();
		expect(status.running).toBe(true);
		expect(status.pr).toBe(42);
		expect(status.cwd).toBe(dir);
		expect(status.launcher).toBe(launcher);
		expect(typeof status.pid).toBe("number");
		expect(status.delivered).toBe(5);
		expect(status.lastLine).toBe("[head] line-5");
		expect(status.overflowed).toBe(false);

		// One watch. A second start must be refused rather than queued: two pollers on one PR
		// double the GitHub polling and the notifications, and the poller keeps no shared state
		// that would let them coordinate.
		const second = await supervisor.start(launcher, { cwd: dir, pr: 43 });
		expect(second.ok).toBe(false);
		if (!second.ok) expect(second.reason).toContain("already running");
	} finally {
		await supervisor.stop("test over");
	}
});

test("starting a new watch resets per-watch delivery status but keeps the previous exit", async () => {
	const firstDir = workspace();
	const secondDir = workspace();
	const firstLauncher = await script(firstDir, 'for n in 1 2 3; do echo "[head] first-$n"; done\nsleep 30\n');
	const secondLauncher = await script(secondDir, "sleep 30\n");
	const { recorded, ...handlers } = sink();
	const supervisor = new PollerSupervisor(handlers, fast());
	try {
		expect((await supervisor.start(firstLauncher, { cwd: firstDir, pr: 11 })).ok).toBe(true);
		await waitFor("the first watch lines", () => lines(recorded).length >= 3);
		await supervisor.stop("first watch over");
		const previousLastExit = supervisor.status().lastExit;
		expect(previousLastExit).toContain("signal SIGTERM");

		expect((await supervisor.start(secondLauncher, { cwd: secondDir, pr: 22 })).ok).toBe(true);
		await new Promise(resolve => setTimeout(resolve, 200));
		const status = supervisor.status();
		expect(status.pr).toBe(22);
		expect(status.delivered).toBe(0);
		expect(status.lastLine).toBeUndefined();
		expect(status.lastExit).toBe(previousLastExit);
	} finally {
		if (supervisor.isRunning()) await supervisor.stop("test cleanup");
	}
});

test("stopping kills the poller's whole process group, not just the launcher", async () => {
	// The poller starts children of its own (gh, and the skill's status script). Killing the
	// launcher alone leaves them running against GitHub with nobody reading them, so the fake
	// leaves a grandchild behind and the test looks for it after the stop.
	const dir = workspace();
	const launcher = await script(dir, 'sleep 45 &\necho "$!" > grandchild.pid\necho "[head] started"\nsleep 45\n');
	const { recorded, ...handlers } = sink();
	const supervisor = new PollerSupervisor(handlers, fast());
	const started = await supervisor.start(launcher, { cwd: dir, pr: 7 });
	expect(started.ok).toBe(true);
	await waitFor("the fake to report its grandchild", () => lines(recorded).length >= 1);
	const grandchild = Number((await readFile(join(dir, "grandchild.pid"), "utf8")).trim());
	expect(Number.isInteger(grandchild)).toBe(true);
	expect(alive(grandchild)).toBe(true);

	const outcome = await supervisor.stop("test over");
	expect(outcome).toContain("the poller ended");
	expect(supervisor.isRunning()).toBe(false);
	await waitFor("the grandchild to be reaped", () => !alive(grandchild));
	expect(alive(grandchild)).toBe(false);
});

test("an already absent group is finalized without sending a signal", async () => {
	const dir = workspace();
	const launcher = await script(dir, "sleep 0.1\n");
	const { recorded, ...handlers } = sink();
	const control = processGroupControl([false]);
	const supervisor = new PollerSupervisor(handlers, fast(), control.ops);
	const started = await supervisor.start(launcher, { cwd: dir, pr: 8 });
	expect(started.ok).toBe(true);
	const pid = started.ok ? started.pid : undefined;
	const outcome = await supervisor.stop("group already gone");
	expect(outcome).toContain("the poller ended");
	expect(control.probes).toEqual([false]);
	expect(control.signals).toEqual([]);
	expect(supervisor.isRunning()).toBe(false);
	if (pid !== undefined) await waitFor("the natural child exit", () => !alive(pid));
	expect(recorded.notices.some(([message]) => message.includes("SIGKILL"))).toBe(false);
});

test("a group that disappears between close and grace is finalized without SIGKILL", async () => {
	const dir = workspace();
	const launcher = await script(dir, "echo close-control\nexit 17\n");
	const { recorded, ...handlers } = sink();
	const control = processGroupControl([true, false]);
	const supervisor = new PollerSupervisor(handlers, fast({ killGraceMs: 120 }), control.ops);
	expect((await supervisor.start(launcher, { cwd: dir, pr: 10 })).ok).toBe(true);
	await waitFor("the close/grace cleanup", () => !supervisor.isRunning());
	expect(control.probes).toEqual([true, false]);
	expect(control.signals).toEqual([{ pid: expect.any(Number), signal: "SIGTERM" }]);
	expect(control.signals.some(({ signal }) => signal === "SIGKILL")).toBe(false);
	expect(recorded.notices.some(([message]) => message.includes("SIGKILL"))).toBe(false);
});

test("a present group still receives SIGKILL only after the grace period", async () => {
	const dir = workspace();
	const launcher = await script(dir, "exit 17\n");
	const { recorded, ...handlers } = sink();
	const control = processGroupControl([true, true]);
	const graceMs = 140;
	const supervisor = new PollerSupervisor(handlers, fast({ killGraceMs: graceMs }), control.ops);
	expect((await supervisor.start(launcher, { cwd: dir, pr: 11 })).ok).toBe(true);
	const startedAt = Date.now();
	await waitFor("the present-group escalation", () => !supervisor.isRunning());
	expect(Date.now() - startedAt).toBeGreaterThanOrEqual(graceMs - 20);
	expect(control.signals.map(({ signal }) => signal)).toEqual(["SIGTERM", "SIGKILL"]);
	expect(control.probes).toEqual([true, true]);
	expect(recorded.notices.some(([message]) => message.includes("SIGKILL was sent to the remaining process group"))).toBe(true);
});

test("a poller that ignores SIGTERM is killed after the grace period", async () => {
	const dir = workspace();
	const launcher = await script(dir, 'trap "" TERM\necho "[head] deaf"\nsleep 45\n');
	const { recorded, ...handlers } = sink();
	const supervisor = new PollerSupervisor(handlers, fast({ killGraceMs: 200 }));
	const started = await supervisor.start(launcher, { cwd: dir, pr: 9 });
	expect(started.ok).toBe(true);
	const pid = started.ok ? started.pid : undefined;
	await waitFor("the fake to start", () => lines(recorded).length >= 1);
	const outcome = await supervisor.stop("test over");
	expect(supervisor.isRunning()).toBe(false);
	if (pid !== undefined) await waitFor("the deaf poller to be reaped", () => !alive(pid));
	const stopNotice = recorded.notices.find(([message]) => message.includes("the watch on PR #9 stopped"))?.[0] ?? "";
	const lastExit = supervisor.status().lastExit ?? "";
	for (const observed of [outcome, lastExit, stopNotice]) {
		expect(observed).toContain("no observed exit");
		expect(observed).toContain("SIGKILL");
		expect(observed).not.toContain("exit code");
		expect(observed).not.toContain("signal SIG");
	}
});

test("an exit reports the code or signal that actually ended the process, not the two the poller documents", async () => {
	// The poller documents 0 for a reached timeout and 1 for an exhausted rate limit. Those are
	// its intentions; a crash, an OOM kill or a stray signal end it too, and reporting them as one
	// of the documented pair would describe a dead watch as a finished one.
	for (const [body, expected] of [
		["echo '[head] bye'\nexit 0\n", "exit code 0"],
		["echo '[head] bye'\nexit 1\n", "exit code 1"],
		["echo '[head] bye'\nexit 42\n", "exit code 42"],
		["echo '[head] bye'\nkill -KILL $$\n", "signal SIGKILL"],
	] as const) {
		const dir = workspace();
		const launcher = await script(dir, body);
		const { recorded, ...handlers } = sink();
		const supervisor = new PollerSupervisor(handlers, fast());
		expect((await supervisor.start(launcher, { cwd: dir, pr: 5 })).ok).toBe(true);
		// The fake prints and exits at once, so its line, its exit and this notice all arrive in
		// the same tick; what the wait actually covers is the child's exec after the spawn event.
		// Under process-creation load that alone was measured at 0.9-2.2s with a tail past 3s
		// (#130), and this test does it four times in a row -- hence its own test timeout below.
		await waitFor(`the exit notice for ${expected}`, () => recorded.notices.some(([message]) => message.includes("ended on its own")), 10_000);
		const notice = recorded.notices.find(([message]) => message.includes("ended on its own"));
		expect(notice?.[0], body).toContain(expected);
		// Everything the poller printed before dying still arrives: an exit is not a reason to
		// drop what was already read.
		expect(lines(recorded), body).toContain("[head] bye");
		expect(supervisor.status().lastExit, body).toContain(expected);
		expect(supervisor.isRunning()).toBe(false);
	}
	// Four sequential spawns: under process-creation load each took 0.9-2.2s (tail past 3s), so
	// the sum overran bun's default 5s test timeout (#130). The test budget covers the four
	// 10s waits above plus spawn and cleanup, so no single wait can be cut short by it.
}, 45_000);

test("a poller that never starts is reported, and stderr rides along with the exit notice", async () => {
	const dir = workspace();
	const { recorded, ...handlers } = sink();
	const supervisor = new PollerSupervisor(handlers, fast());
	// A launcher that is not there at all: node reports this asynchronously on the child, so the
	// adapter has to surface it or the watch simply never produces anything.
	const failed = await supervisor.start(join(dir, "absent.sh"), { cwd: dir, pr: 3 });
	expect(failed.ok).toBe(false);
	if (!failed.ok) expect(failed.reason).toContain("could not be started");
	await waitFor("the spawn failure notice", () => recorded.notices.some(([message]) => message.includes("reported an error")));

	const withStderr = workspace();
	const launcher = await script(withStderr, 'echo "[head] hi"\necho "gh: not logged in" >&2\nexit 3\n');
	const second = sink();
	const supervisor2 = new PollerSupervisor(second, fast());
	expect((await supervisor2.start(launcher, { cwd: withStderr, pr: 4 })).ok).toBe(true);
	await waitFor("the exit notice", () => second.recorded.notices.some(([message]) => message.includes("ended on its own")));
	const notice = second.recorded.notices.find(([message]) => message.includes("ended on its own"));
	expect(notice?.[0]).toContain("exit code 3");
	expect(notice?.[0]).toContain("gh: not logged in");
});

test("stderr is kept bounded, newest first, so a chatty poller cannot grow the adapter", async () => {
	const dir = workspace();
	// 200 lines of 50 bytes against a 512-byte cap.
	const launcher = await script(dir, 'for n in $(seq 1 200); do printf "stderr-padding-line-%04d-aaaaaaaaaaaaaaaaaaaa\\n" "$n" >&2; done\necho "[head] done"\nexit 7\n');
	const { recorded, ...handlers } = sink();
	const supervisor = new PollerSupervisor(handlers, fast({ maxStderrBytes: 512 }));
	expect((await supervisor.start(launcher, { cwd: dir, pr: 8 })).ok).toBe(true);
	await waitFor("the exit notice", () => recorded.notices.some(([message]) => message.includes("ended on its own")));
	const notice = recorded.notices.find(([message]) => message.includes("ended on its own"))?.[0] ?? "";
	expect(notice).toContain("exit code 7");
	// The tail is what a crash explains itself with, so the newest lines are the ones kept.
	expect(notice).toContain("stderr-padding-line-0200");
	expect(notice).not.toContain("stderr-padding-line-0001");
	// The notice carries the cap, not the whole stream.
	expect(notice.length).toBeLessThan(2_000);
});

test("an overflowing buffer stops the watch, says so, and does not pretend nothing was missed", async () => {
	const dir = workspace();
	// Far more lines than the buffer holds, faster than a delivery window.
	const launcher = await script(dir, 'for n in $(seq 1 5000); do echo "[head] flood-$n"; done\nsleep 30\n');
	const { recorded, ...handlers } = sink();
	// A delivery window long enough that the flood lands before the first batch goes out.
	const supervisor = new PollerSupervisor(handlers, fast({ maxBufferedLines: 20, batchWindowMs: 10_000 }));
	try {
		expect((await supervisor.start(launcher, { cwd: dir, pr: 11 })).ok).toBe(true);
		await waitFor("the overflow notice", () => recorded.notices.some(([message]) => message.includes("overflowed")));
		const notice = recorded.notices.find(([message]) => message.includes("overflowed"));
		expect(notice?.[1]).toBe("error");
		// The three things the user has to be told: it stopped, output was lost, and a restart
		// cannot recover it.
		expect(notice?.[0]).toContain("The watch is stopping");
		expect(notice?.[0]).toContain("NOT read");
		expect(notice?.[0]).toContain("--since");
		expect(supervisor.status().overflowed).toBe(true);
		// What had already been read is handed over rather than dropped on the way out.
		expect(lines(recorded).length).toBeGreaterThan(0);
		expect(lines(recorded)[0]).toBe("[head] flood-1");
		await waitFor("the watch to stop", () => !supervisor.isRunning());
	} finally {
		await supervisor.stop("test over");
	}
});

test("lines are delivered in order and none are lost while the session cannot take them", async () => {
	// The adapter's half of "an event that arrives while the session is busy is not lost": the
	// sink is the session, and here it simply does not run for a while. Everything the poller
	// printed in that window still arrives, in order, once it does.
	// What this does NOT measure is OMP's own delivery once sendMessage is called -- that needs a
	// real OMP session and is recorded as unmeasured.
	const dir = workspace();
	const launcher = await script(dir, 'for n in $(seq 1 60); do echo "[head] ordered-$n"; done\nsleep 30\n');
	const recorded: Recorded = { batches: [], notices: [] };
	let accepting = false;
	const held: string[][] = [];
	const supervisor = new PollerSupervisor(
		{
			deliver: batch => (accepting ? recorded.batches.push(batch) : held.push(batch)),
			notify: (message, level) => recorded.notices.push([message, level]),
		},
		fast({ maxBufferedLines: 500 }),
	);
	try {
		expect((await supervisor.start(launcher, { cwd: dir, pr: 13 })).ok).toBe(true);
		await waitFor("the poller to finish printing", () => held.flat().length >= 60);
		accepting = true;
		expect(held.flat()).toEqual(Array.from({ length: 60 }, (_unused, index) => `[head] ordered-${index + 1}`));
		// Batches respect the cap, so one burst never becomes one enormous message.
		for (const batch of held) expect(batch.length).toBeLessThanOrEqual(DEFAULT_LIMITS.maxBatchLines);
		expect(supervisor.status().overflowed).toBe(false);
	} finally {
		await supervisor.stop("test over");
	}
});

test("stopping an idle supervisor is not an error", async () => {
	const { recorded, ...handlers } = sink();
	const supervisor = new PollerSupervisor(handlers, fast());
	expect(await supervisor.stop("nothing to do")).toBe("no watch is running");
	expect(recorded.notices).toEqual([]);
});

// ---- The lifecycle holes review found, each with the condition that exposed it ----

test("a spawn that never produces a process ends the run instead of wedging the supervisor", async () => {
	// A missing cwd (or a launcher that disappears between the resolve and the spawn) makes node
	// emit "error" and nothing else -- no exit, no close. Leaving the run set on that path is the
	// worst failure this class has: status reports a watch that does not exist, every later start
	// is refused as a duplicate, and stop() waits for an exit that cannot arrive.
	const dir = workspace();
	const launcher = await script(dir, "sleep 30\n");
	const { recorded, ...handlers } = sink();
	const supervisor = new PollerSupervisor(handlers, fast());
	const failed = await supervisor.start(launcher, { cwd: join(dir, "does-not-exist"), pr: 1 });
	expect(failed.ok).toBe(false);
	if (!failed.ok) expect(failed.reason).toContain("could not be started");

	await waitFor("the spawn failure notice", () => recorded.notices.some(([message]) => message.includes("reported an error")));
	await waitFor("the run to end", () => !supervisor.isRunning());
	expect(supervisor.status().running).toBe(false);
	expect(supervisor.status().lastExit).toContain("never started");

	// The two things a wedged supervisor would refuse.
	const stopped = await Promise.race([supervisor.stop("after the failure"), new Promise<string>(resolve => setTimeout(() => resolve("STOP HUNG"), 2_000))]);
	expect(stopped).not.toBe("STOP HUNG");
	const again = await supervisor.start(launcher, { cwd: dir, pr: 2 });
	expect(again.ok).toBe(true);
	await supervisor.stop("test over");
});

test("delayed stderr from an old run does not contaminate the next run notice", async () => {
	const dir = workspace();
	const oldDescendantPath = join(dir, "old-stderr.pid");
	// The forked child leaves the supervisor's process group, keeps the old stderr pipe open, and
	// writes only after the old run's short drain/grace deadline. The next leader stays alive long
	// enough for that delayed callback to land while the new run owns the shared stderrTail.
	// perl runs in the foreground: its parent prints the pid and exits as soon as it has forked,
	// so the leader cannot exit -- and start the drain/grace countdown that ends in a group
	// SIGKILL -- before the pid is on disk. Backgrounded, perl's own startup raced that 200ms
	// window and lost under load (#130).
	const oldLauncher = join(dir, "old-poller.sh");
	await writeFile(oldLauncher, `#!/usr/bin/env bash\nperl -MPOSIX -e 'if (($pid = fork()) == 0) { POSIX::setsid(); select undef, undef, undef, 0.35; print STDERR "OLD-LATE\\n"; exit 0 } print "$pid\\n";' > ${oldDescendantPath}\necho "[head] old"\nexit 0\n`);
	await chmod(oldLauncher, 0o755);
	const newLauncher = join(dir, "new-poller.sh");
	await writeFile(newLauncher, '#!/usr/bin/env bash\necho "NEW-ERR" >&2\nsleep 0.6\nexit 3\n');
	await chmod(newLauncher, 0o755);
	const { recorded, ...handlers } = sink();
	const supervisor = new PollerSupervisor(handlers, fast({ killGraceMs: 100 }));
	let oldDescendant: number | undefined;
	try {
		expect((await supervisor.start(oldLauncher, { cwd: dir, pr: 33 })).ok).toBe(true);
		await waitFor("the old run's stdout", () => lines(recorded).includes("[head] old"));
		await waitFor("the old stderr descendant pid", () => {
			try {
				oldDescendant = Number(readFileSync(oldDescendantPath, "utf8").trim());
				return Number.isInteger(oldDescendant) && oldDescendant > 0;
			} catch {
				return false;
			}
		});
		if (oldDescendant === undefined) throw new Error("the old stderr descendant did not start");
		await waitFor("the old run to finalize", () => !supervisor.isRunning());
		expect(alive(oldDescendant)).toBe(true);

		expect((await supervisor.start(newLauncher, { cwd: dir, pr: 34 })).ok).toBe(true);
		await waitFor("the new run notice", () => recorded.notices.some(([message]) => message.includes("PR #34") && message.includes("ended on its own")));
		const notice = recorded.notices.find(([message]) => message.includes("PR #34") && message.includes("ended on its own"))?.[0] ?? "";
		expect(notice).toContain("NEW-ERR");
		expect(notice).not.toContain("OLD-LATE");
	} finally {
		if (supervisor.isRunning()) await supervisor.stop("test cleanup");
		if (oldDescendant !== undefined && alive(oldDescendant)) {
			try {
				process.kill(oldDescendant, "SIGKILL");
			} catch {
				// The saved child already exited between the liveness check and cleanup.
			}
		}
	}
});

test("a descendant that ignores SIGTERM is killed even though its leader exited on it", async () => {
	// The leader dies on SIGTERM and takes this.run with it, so an escalation conditioned on the
	// run still being current never fires -- and stop() reports success while a detached descendant
	// keeps polling, and keeps posting to GitHub.
	const dir = workspace();
	const launcher = await script(dir, `bash -c 'trap "" TERM; sleep 0.1; echo $$ > ${join(dir, "deaf.pid")}; sleep 40' &\necho "[head] up"\nsleep 40\n`);
	const { recorded, ...handlers } = sink();
	const supervisor = new PollerSupervisor(handlers, fast({ killGraceMs: 400 }));
	let deaf: number | undefined;
	try {
		expect((await supervisor.start(launcher, { cwd: dir, pr: 3 })).ok).toBe(true);
		await waitFor("the fake to report its deaf descendant", () => lines(recorded).length >= 1);
		await waitFor("a valid deaf descendant pid", () => {
			try {
				const value = readFileSync(join(dir, "deaf.pid"), "utf8").trim();
				if (!/^[1-9][0-9]*$/.test(value)) return false;
				const candidate = Number(value);
				if (!Number.isSafeInteger(candidate) || candidate <= 0) return false;
				deaf = candidate;
				return true;
			} catch {
				return false;
			}
		});
		if (deaf === undefined) throw new Error("the deaf descendant did not write a valid pid");
		expect(alive(deaf)).toBe(true);

		const outcome = await supervisor.stop("test over");
		await waitFor("the deaf descendant to be reaped", () => !alive(deaf!));
		expect(alive(deaf)).toBe(false);
		// And the report says what happened rather than claiming a clean stop.
		expect(outcome).toContain("SIGKILL was sent to its process group");
		expect(recorded.notices.some(([message]) => message.includes("SIGKILL was sent to the process group"))).toBe(true);
	} finally {
		// Keep cleanup independent of every assertion and of whether the descendant PID was written.
		// supervisor.stop() owns the saved process group; the direct fallback uses only this fixture's
		// PID, never a host-wide process search.
		if (supervisor.isRunning()) await supervisor.stop("test cleanup");
		if (deaf !== undefined && alive(deaf)) {
			try {
				process.kill(deaf, "SIGKILL");
			} catch {
				// The saved child already exited between the liveness check and cleanup.
			}
		}
	}
});

test("an unexpected leader exit still terminates a descendant that closed its stdio", async () => {
	const dir = workspace();
	const descendantPath = join(dir, "redirected.pid");
	// The leader waits for the descendant's pid file before it exits: its exit starts the
	// drain/grace countdown that ends in a group SIGKILL, and a descendant still starting up when
	// that lands never writes its pid (#130). The grace is wide enough that the liveness check
	// below runs well before any SIGKILL even on a slow host.
	const launcher = await script(
		dir,
		`bash -c 'trap "" TERM; echo $$ > ${descendantPath}; exec </dev/null >/dev/null 2>/dev/null; while :; do sleep 1; done' &
n=0; until [ -s ${descendantPath} ]; do n=$((n + 1)); [ "$n" -ge 500 ] && exit 99; sleep 0.01; done
echo "[head] leader-exits"
exit 17
`,
	);
	const { recorded, ...handlers } = sink();
	const supervisor = new PollerSupervisor(handlers, fast({ killGraceMs: 1_000 }));
	let descendant: number | undefined;
	try {
		expect((await supervisor.start(launcher, { cwd: dir, pr: 31 })).ok).toBe(true);
		await waitFor("the redirected descendant pid", () => {
			try {
				descendant = Number(readFileSync(descendantPath, "utf8").trim());
				return Number.isInteger(descendant) && descendant > 0;
			} catch {
				return false;
			}
		});
		if (descendant === undefined) throw new Error("the redirected descendant did not start");
		expect(alive(descendant)).toBe(true);

		await waitFor("the unexpected-exit cleanup", () => !supervisor.isRunning());
		await waitFor("the redirected descendant to terminate", () => !alive(descendant!));
		expect(alive(descendant)).toBe(false);
		expect(recorded.notices.some(([message]) => message.includes("SIGKILL was sent to the remaining process group"))).toBe(true);
		expect(supervisor.status().lastExit).toContain("remaining group SIGKILL sent");
	} finally {
		if (supervisor.isRunning()) await supervisor.stop("test cleanup");
		if (descendant !== undefined && alive(descendant)) {
			try {
				process.kill(descendant, "SIGKILL");
			} catch {
				// The child already exited between the liveness check and cleanup.
			}
		}
	}
});

test("a cooperative descendant gets the full SIGTERM grace before any SIGKILL", async () => {
	const dir = workspace();
	const pidPath = join(dir, "cooperative.pid");
	const cleanPath = join(dir, "cooperative.clean");
	// The descendant is started through a small perl reaper rather than directly: the reaper
	// forks it (so it is born into the leader's process group), then leaves that group with
	// setsid() and waits for it. The leader itself still exits the instant SIGTERM arrives, so
	// the supervisor sees exactly the scenario in the name -- a leader gone, a cooperative
	// descendant still in the group -- and has to hold the grace. When the descendant finishes,
	// the reaper collects it, so the group empties on every host: an orphan handed to PID 1
	// would stay a zombie in the group wherever PID 1 does not reap, kill(-pgid, 0) would keep
	// succeeding, and the deadline would send a SIGKILL the supervisor was right to send. The
	// reaper ignores SIGTERM only after the fork: an ignore inherited across exec cannot be
	// trapped by the descendant's bash (#130).
	const descendant = join(dir, "descendant.sh");
	await writeFile(
		descendant,
		`#!/usr/bin/env bash\ntrap "echo term > ${join(dir, "cooperative.term")}; sleep 0.05; echo clean > ${cleanPath}; exit 0" TERM\necho $$ > ${pidPath}\nexec </dev/null >/dev/null 2>/dev/null\nwhile :; do sleep 1; done\n`,
	);
	await chmod(descendant, 0o755);
	const launcher = await script(
		dir,
		`perl -MPOSIX -e '$p = fork(); if ($p == 0) { exec "bash", $ARGV[0] } $SIG{TERM} = "IGNORE"; POSIX::setsid(); waitpid($p, 0); exit 0' ${descendant} </dev/null >/dev/null 2>&1 &
trap "exit 0" TERM
echo "[head] cooperative"
while :; do sleep 1; done
`,
	);
	const { recorded, ...handlers } = sink();
	// The descendant's cooperative cleanup (trap -> sleep 0.05 -> echo) took 145-334ms unloaded
	// and 237-427ms under process-creation load; a 1.2s grace lost to a stalled CI host once in
	// three runs (#130). The grace is the test's own parameter, so it is set wide enough that
	// the cleanup finishing inside it is the ordinary case, not a race.
	const supervisor = new PollerSupervisor(handlers, fast({ killGraceMs: 3_000 }));
	try {
		expect((await supervisor.start(launcher, { cwd: dir, pr: 32 })).ok).toBe(true);
		await waitFor("the cooperative descendant", () => {
			try {
				return Number(readFileSync(pidPath, "utf8").trim()) > 0;
			} catch {
				return false;
			}
		});

		const startedAt = Date.now();
		await supervisor.stop("test over");
		const elapsedMs = Date.now() - startedAt;
		// stop() honored the grace instead of returning on the leader's exit: the leader dies on
		// SIGTERM within milliseconds while the descendant is still in the group, so anything
		// near the grace proves the wait happened. A floor well under the grace, not a measure
		// of the descendant's speed.
		expect(elapsedMs).toBeGreaterThanOrEqual(1_000);
		// By the time stop() resolved, the descendant had already finished its cleanup: the
		// supervisor did not call the watch done while a cooperative child was still working.
		// Read synchronously, before any further waiting, so a late write cannot satisfy this.
		const cleanAtStop = (() => {
			try {
				return readFileSync(cleanPath, "utf8").trim();
			} catch {
				return "<absent>";
			}
		})();
		expect(cleanAtStop).toBe("clean");
		// The invariant in the name, stated directly: the group was gone by the deadline, so no
		// SIGKILL was sent -- not to the group, and not reported anywhere.
		expect(supervisor.status().lastExit).not.toContain("SIGKILL");
		expect(recorded.notices.some(([message]) => message.includes("SIGKILL"))).toBe(false);
	} finally {
		if (supervisor.isRunning()) await supervisor.stop("test cleanup");
	}
	// Nominally the full 3s grace; the file default of 15s is too close to that under load (#130).
}, 20_000);

test("the buffer stops growing once it has overflowed, however long the poller keeps writing", async () => {
	// Declaring the overflow is not the same as acting on it: without closing the buffer, every
	// later line was still appended, the configured caps stopped applying, and the run ended by
	// delivering the whole oversized backlog.
	const dir = workspace();
	// Ignores SIGTERM from the start, so it is still writing throughout the stop's grace period.
	const launcher = await script(dir, 'trap "" TERM\nfor n in $(seq 1 50000); do echo "[x] $n"; done\nsleep 5\n');
	const { recorded, ...handlers } = sink();
	const supervisor = new PollerSupervisor(handlers, fast({ maxBufferedLines: 10, maxBufferedBytes: 1024, batchWindowMs: 60_000, killGraceMs: 1_500 }));
	try {
		expect((await supervisor.start(launcher, { cwd: dir, pr: 4 })).ok).toBe(true);
		await waitFor("the overflow", () => supervisor.status().overflowed);
		const settled = supervisor.status().pending;
		await new Promise(resolve => setTimeout(resolve, 600));
		// Nothing was added after the overflow: the flush emptied it and the buffer is closed.
		expect(supervisor.status().pending).toBe(settled);
		expect(supervisor.status().pending).toBeLessThanOrEqual(10);
		// What HAD been read still went out rather than being dropped.
		expect(lines(recorded).length).toBeGreaterThan(0);
		expect(lines(recorded)[0]).toBe("[x] 1");
	} finally {
		await supervisor.stop("test over");
	}
});

test("output written after the leader exits is still delivered, and the wait for it is bounded", async () => {
	// A descendant inherits the pipe and writes after the leader is gone. Finalizing on "exit"
	// discarded those lines -- or, if another watch had started, would have handed them to it.
	const dir = workspace();
	const launcher = await script(dir, `bash -c 'sleep 0.4; echo "[late] after-leader-exit"' &\necho "[head] leader-line"\nexit 0\n`);
	const { recorded, ...handlers } = sink();
	const supervisor = new PollerSupervisor(handlers, fast({ killGraceMs: 3_000 }));
	expect((await supervisor.start(launcher, { cwd: dir, pr: 5 })).ok).toBe(true);
	await waitFor("the late line", () => lines(recorded).some(line => line.includes("[late]")));
	expect(lines(recorded)).toEqual(["[head] leader-line", "[late] after-leader-exit"]);
	await waitFor("the run to end", () => !supervisor.isRunning());
	expect(supervisor.status().lastExit).toContain("exit code 0");
});

test("a descendant holding the pipe open does not keep the run alive forever", async () => {
	// The other side of waiting for close: a grandchild that never releases stdout would hold the
	// run open indefinitely, so the wait is bounded by the same grace a stop uses.
	const dir = workspace();
	const launcher = await script(dir, "bash -c 'sleep 30' &\necho \"[head] leader-line\"\nexit 0\n");
	const { recorded, ...handlers } = sink();
	const supervisor = new PollerSupervisor(handlers, fast({ killGraceMs: 300 }));
	expect((await supervisor.start(launcher, { cwd: dir, pr: 6 })).ok).toBe(true);
	await waitFor("the run to end despite the held pipe", () => !supervisor.isRunning(), 6_000);
	expect(supervisor.status().lastExit).toContain("exit code 0");
	await supervisor.stop("test over");
});
