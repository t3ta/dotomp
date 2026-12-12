import { afterEach, expect, test } from "bun:test";
import { chmod, cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync, mkdtempSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { LAUNCHER_RELATIVE_PATH, resolveLauncher, setLauncherHomeForTests } from "./launcher";
import { DEFAULT_LIMITS, PollerSupervisor, type MonitorLimits, type NoticeLevel } from "./supervisor";

// The REAL poller, end to end: the shared skill's own pr_watch_poll.sh and pr_watch_poll.py, with
// the sibling modules it imports, started by the real adapter and read the way production reads
// it. The fake-poller tests prove the supervisor's own behaviour; these prove that the thing the
// supervisor is pointed at actually starts, accepts the argv this adapter builds, finds its
// dependencies, and emits lines in the shape the adapter delivers.
//
// These runs are not meant to reach GitHub, and the arrangement is described exactly rather than
// claimed as a guarantee: it is a copy of the scripts with one endpoint constant replaced, not an
// OS-level network block. A run that found a way around the replacement would go out.
// The arrangement:
//   * an isolated HOME holds a COPY of the skill's scripts directory, so the launcher resolves to
//     it and not to the one installed on this machine;
//   * a `gh` stub is first on PATH. It RECORDS every argv, answers a closed set of read shapes,
//     and refuses everything else by name -- `pr comment` above all, the one write the poller
//     makes (`@codex review`);
//   * `conditional_comment_poll.py` does NOT go through gh, so the gh stub alone blocks nothing there. It builds requests with urllib
//     against a hardcoded `API_ROOT = "https://api.github.com"` (one occurrence, no environment
//     override), so a token alone would put real traffic on the wire. The copy's constant is
//     rewritten to a local server and the copy is then checked to contain no reference to the
//     real host. That check is a string check on the copy, which is weaker than a network block:
//     it catches a constant this test did not know about, not a request built some other way.

const SOURCE_SCRIPTS = join(homedir(), ".agents", "skills", "pr-watch", "scripts");
const REAL_API_HOST = "api.github.com";

const workspace = () => realpathSync(mkdtempSync(join(tmpdir(), "pr-watch-monitor-live-")));

const GH_STUB = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$GH_STUB_LOG"
case "$*" in
  "repo view --json nameWithOwner")
    echo '{"nameWithOwner":"stub-owner/stub-repo"}' ;;
  "pr view "*"--json number")
    echo '{"number":4242}' ;;
  "pr view "*"--json title")
    echo '{"title":"stubbed pull request"}' ;;
  "pr view "*"--json headRefOid")
    echo '{"headRefOid":"1111111111111111111111111111111111111111"}' ;;
  "pr checks "*)
    # gh reports a branch with no checks on stderr with a nonzero exit; the poller reads that
    # wording, so the stub reproduces it rather than printing an empty list.
    echo "no checks reported on this branch" >&2
    exit 1 ;;
  "api rate_limit"*)
    echo "5000" ;;
  *)
    echo "gh stub: refused \\$*" >&2
    exit 1 ;;
esac
`;

type Harness = { home: string; scripts: string; repo: string; ghLog: string; launcher: string };

async function harness(): Promise<Harness> {
	const home = workspace();
	const scripts = join(home, ".agents", "skills", "pr-watch", "scripts");
	await mkdir(join(scripts, ".."), { recursive: true });
	// The whole directory: pr_watch_poll.py imports ci_budget_state, conditional_comment_poll,
	// incremental_event_poll, poll_interval_state and pr_watch_state from beside itself, and
	// copying the launcher alone would prove nothing about those.
	await cp(SOURCE_SCRIPTS, scripts, { recursive: true });
	const launcher = join(home, ".agents", LAUNCHER_RELATIVE_PATH);
	await chmod(launcher, 0o755);

	const bin = join(home, "stub-bin");
	await mkdir(bin, { recursive: true });
	const ghLog = join(home, "gh-argv.log");
	await writeFile(join(bin, "gh"), GH_STUB);
	await chmod(join(bin, "gh"), 0o755);
	await writeFile(ghLog, "");
	applyEnv({
		PATH: `${bin}:${process.env.PATH ?? ""}`,
		HOME: home,
		GH_STUB_LOG: ghLog,
		// The poller reads these; one second keeps a test from waiting out the 60s default.
		PR_WATCH_POLL_INTERVAL: "1",
		PR_WATCH_HEARTBEAT_INTERVAL: "1",
		PR_WATCH_STATE_ROOT: join(home, "state"),
		// Removed rather than replaced: a stub answering with a token would still put one in the
		// child's environment. Tests that need one set it explicitly, and only alongside the
		// redirected API root below.
		GH_TOKEN: undefined,
		GITHUB_TOKEN: undefined,
		GH_HOST: undefined,
	});
	setLauncherHomeForTests(home);
	return { home, scripts, repo: workspace(), ghLog, launcher };
}

// Point the copy's one outbound constant at a local server, then check that the real host name is
// absent from the copy. This is a string check on files, not a network block: it catches a second
// hardcoded URL appearing in a future version of these scripts, and it does not catch a request
// assembled some other way. Described as what it is so nobody reads it as a guarantee.
async function containNetwork(scripts: string, origin: string): Promise<void> {
	const target = join(scripts, "conditional_comment_poll.py");
	const source = await readFile(target, "utf8");
	expect(source).toContain(`API_ROOT = "https://${REAL_API_HOST}"`);
	await writeFile(target, source.replace(`https://${REAL_API_HOST}`, origin));
	for (const name of ["conditional_comment_poll.py", "conditional_rest_fetch.py", "incremental_event_poll.py", "pr_status_check.py", "pr_watch_poll.py"]) {
		expect(await readFile(join(scripts, name), "utf8"), name).not.toContain(REAL_API_HOST);
	}
}

// The child inherits process.env (the supervisor passes no env of its own, deliberately), so the
// isolation is installed here and taken back afterwards.
const savedEnv = new Map<string, string | undefined>();

function applyEnv(env: Record<string, string | undefined>): void {
	for (const [key, value] of Object.entries(env)) {
		if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

afterEach(() => {
	for (const [key, value] of savedEnv) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	savedEnv.clear();
	setLauncherHomeForTests(undefined);
});

async function waitFor(label: string, predicate: () => boolean, timeoutMs = 25_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise(resolve => setTimeout(resolve, 50));
	}
	throw new Error(`timed out waiting for ${label}`);
}

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

const limits = (overrides: Partial<MonitorLimits> = {}): MonitorLimits => ({ ...DEFAULT_LIMITS, batchWindowMs: 50, killGraceMs: 1_000, ...overrides });

const calls = async (path: string): Promise<string[]> => (await readFile(path, "utf8")).split("\n").filter(line => line.length > 0);

// The machine running the tests may not have the shared skill installed; that is a missing
// fixture, not a failure of this extension.
const installed = existsSync(join(SOURCE_SCRIPTS, "pr_watch_poll.sh"));

test.skipIf(!installed)(
	"the real launcher runs, its dependencies resolve, and a dependency failure reaches the user with the exit code and stderr that caused it",
	async () => {
		// No token at all -- which is also the state of any host where `gh auth` has not been run.
		// The poller resolves one in its constructor (conditional_comment_poll._auth_token: GH_TOKEN,
		// GITHUB_TOKEN, then `gh auth token`) and raises when it cannot, so this run reaches Python,
		// imports every sibling module, accepts the argv the adapter built, and dies on a real
		// dependency. Everything before the failure is what this asserts; the failure itself is the
		// adapter's error path against a real traceback rather than a fake one.
		const context = await harness();
		const resolved = await resolveLauncher();
		expect(resolved.ok).toBe(true);
		if (!resolved.ok) return;
		expect(resolved.path).toBe(context.launcher);

		const delivered: string[] = [];
		const notices: [string, NoticeLevel | undefined][] = [];
		const supervisor = new PollerSupervisor({ deliver: batch => delivered.push(...batch), notify: (message, level) => notices.push([message, level]) }, limits());
		expect((await supervisor.start(resolved.path, { cwd: context.repo, pr: 4242, since: "2026-09-09T00:00:00Z" })).ok).toBe(true);

		await waitFor("the exit notice", () => notices.some(([message]) => message.includes("ended on its own")));
		const notice = notices.find(([message]) => message.includes("ended on its own"));
		// The real code got far enough to ask for a token, which means bash found an interpreter and
		// Python imported conditional_comment_poll from beside pr_watch_poll.py.
		expect(notice?.[0]).toContain("exit code 1");
		expect(notice?.[0]).toContain("GitHub API token could not be resolved");
		expect(notice?.[0]).toContain("pr_watch_poll.py");
		expect(notice?.[1]).toBe("error");
		expect(supervisor.isRunning()).toBe(false);
		expect(supervisor.status().lastExit).toContain("exit code 1");

		// It asked gh for the token and nothing else; no write was attempted.
		const recorded = await calls(context.ghLog);
		expect(recorded).toContain("auth token");
		expect(recorded.filter(call => call.includes("pr comment"))).toEqual([]);
	},
	30_000,
);

test.skipIf(!installed)(
	"with its API root contained on localhost the real poller polls, and its lines arrive in the adapter's event shape",
	async () => {
		const context = await harness();
		const seen: string[] = [];
		const server = Bun.serve({
			port: 0,
			fetch(request) {
				const url = new URL(request.url);
				seen.push(`${request.method} ${url.pathname}`);
				// Empty pages: the poller's job here is to run its loop and print, not to classify.
				return new Response("[]", { status: 200, headers: { "content-type": "application/json", etag: '"stub"' } });
			},
		});
		try {
			await containNetwork(context.scripts, server.url.origin.replace(/\/$/, ""));
			// A token that only ever reaches the local server above.
			applyEnv({ GH_TOKEN: "stub-token-not-a-credential" });

			const delivered: string[] = [];
			const notices: [string, NoticeLevel | undefined][] = [];
			const supervisor = new PollerSupervisor({ deliver: batch => delivered.push(...batch), notify: (message, level) => notices.push([message, level]) }, limits());
			const started = await supervisor.start(context.launcher, { cwd: context.repo, pr: 4242, since: "2026-09-09T00:00:00Z" });
			expect(started.ok).toBe(true);
			const pid = started.ok ? started.pid : undefined;
			try {
				// One line is the whole point: bash found an interpreter, Python found its siblings,
				// parse_args accepted this adapter's argv, and stdout arrived as a LINE rather than a
				// buffer -- which is the property the poller sets line_buffering for and the reason a
				// Monitor-shaped adapter works at all.
				await waitFor(
					`a line from the real poller (notices so far: ${notices.map(([message]) => message).join(" | ")})`,
					() => delivered.length > 0 || notices.some(([message]) => message.includes("ended on its own")),
				);
				expect(notices.filter(([message]) => message.includes("ended on its own")), "the poller should still be running").toEqual([]);
				expect(delivered[0]).toContain("[pr-watch]");
				expect(delivered.join("\n")).toContain("4242");

				// It reached both layers: gh for the shapes gh owns, and the contained HTTP root for
				// the comment endpoints conditional_comment_poll fetches directly.
				const recorded = await calls(context.ghLog);
				expect(recorded.some(call => call.startsWith("repo view"))).toBe(true);
				await waitFor("a request to the contained API root", () => seen.length > 0);
				expect(seen.some(entry => entry.includes("/repos/stub-owner/stub-repo/"))).toBe(true);

				// The one write the poller can make. Nothing in this run should reach it; if a change
				// ever does, the stub refuses it and this records that it was attempted.
				expect(recorded.filter(call => call.includes("pr comment")), recorded.join(" | ")).toEqual([]);
			} finally {
				await supervisor.stop("integration test over");
			}
			expect(supervisor.isRunning()).toBe(false);
			if (pid !== undefined) await waitFor("the poller and its children to be reaped", () => !alive(pid));
		} finally {
			server.stop(true);
		}
	},
	40_000,
);

test.skipIf(!installed)("the stub refuses the poller's only write rather than letting it through", async () => {
	// Proving the harness itself. A run that never exercised the refusal could not tell "the poller
	// did not post" from "the stub would have let it".
	const context = await harness();
	const attempt = Bun.spawnSync(["gh", "pr", "comment", "4242", "--body", "@codex review"], { env: process.env as Record<string, string> });
	expect(attempt.exitCode).not.toBe(0);
	expect(attempt.stderr.toString()).toContain("refused");
	expect((await calls(context.ghLog)).some(call => call.includes("pr comment"))).toBe(true);
});
