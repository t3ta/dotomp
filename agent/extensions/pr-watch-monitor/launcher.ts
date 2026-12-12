import { homedir } from "node:os";
import { join } from "node:path";
import { stat } from "node:fs/promises";

// The program this adapter runs is the shared skill's own launcher, and nothing a caller says
// chooses it. There is no command parameter anywhere in this extension: the executable is found
// at a fixed relative path under a fixed directory name in the user's home, so the only thing a
// tool call decides is WHICH pull request the poller watches. That is the whole difference
// between this and a general shell-execution tool, and it is enforced here rather than by
// validating a string somebody passed in.
//
// The canonical shared-skill installation is the only location this adapter may run. A missing,
// broken, unreadable, or unusable canonical path is reported; it never selects a per-CLI copy.
export const LAUNCHER_RELATIVE_PATH = join("skills", "pr-watch", "scripts", "pr_watch_poll.sh");

export type LauncherResolution = { ok: true; path: string } | { ok: false; reason: string };

// The home the resolver reads, replaceable only from a test. Production passes nothing and gets
// the real one; a test points this at a directory it built, so no test ever resolves -- let alone
// spawns -- the launcher installed on the machine running it. Mirrors setExecTransportForTests in
// the pr-watch extension.
let homeForTests: string | undefined;

export function setLauncherHomeForTests(home: string | undefined): void {
	homeForTests = home;
}

export async function resolveLauncher(home: string = homeForTests ?? homedir()): Promise<LauncherResolution> {
	const candidate = join(home, ".agents", LAUNCHER_RELATIVE_PATH);
	// stat follows healthy symlinks, which is the same path spawn will use. ENOENT is deliberately
	// reported too: it covers both an absent entry and a dangling terminal/ancestor symlink, and
	// neither case permits trying a non-canonical launcher.
	let info: Awaited<ReturnType<typeof stat>>;
	try {
		info = await stat(candidate);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		return { ok: false, reason: `could not inspect ${candidate}: ${detail}` };
	}
	if (!info.isFile()) return { ok: false, reason: `${candidate} exists but is not a file` };
	// The launcher is spawned directly, so the execute bit is a precondition rather than a detail.
	if ((info.mode & 0o111) === 0) return { ok: false, reason: `${candidate} is not executable` };
	return { ok: true, path: candidate };
}

// The arguments the poller accepts from this adapter. Every one is a value with a shape, never a
// fragment of a command line: the poller's own option names are spelled here, in this file, and
// a caller supplies only what fills them.
export type WatchRequest = { cwd: string; pr: number; since?: string };

export type RequestValidation = { ok: true; request: WatchRequest } | { ok: false; reason: string };

// A UTC instant as the poller's `--since` is documented to take. Deliberately strict: the value
// travels into a subprocess argument, and "parse it loosely and hope" is how a validator stops
// being one.
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

function isRealUtcInstant(value: string): boolean {
	const year = Number(value.slice(0, 4));
	const month = Number(value.slice(5, 7));
	const day = Number(value.slice(8, 10));
	const hour = Number(value.slice(11, 13));
	const minute = Number(value.slice(14, 16));
	const second = Number(value.slice(17, 19));
	if (year < 1 || month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false;
	const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
	const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
	return day >= 1 && day <= (daysInMonth ?? 0);
}

export function validateRequest(input: { cwd?: unknown; pr?: unknown; since?: unknown }): RequestValidation {
	const { cwd, pr, since } = input;
	if (typeof cwd !== "string" || cwd.length === 0) return { ok: false, reason: "cwd must be a non-empty absolute path" };
	if (!cwd.startsWith("/")) return { ok: false, reason: `cwd must be absolute, got ${JSON.stringify(cwd)}` };
	if (typeof pr !== "number" || !Number.isInteger(pr) || pr <= 0) return { ok: false, reason: "pr must be a positive integer" };
	if (since !== undefined) {
		if (typeof since !== "string" || !ISO_UTC.test(since) || !isRealUtcInstant(since)) {
			return { ok: false, reason: `since must be an ISO 8601 UTC instant such as 2026-09-09T09:28:33Z, got ${JSON.stringify(since)}` };
		}
	}
	return { ok: true, request: { cwd, pr, ...(since === undefined ? {} : { since }) } };
}

// The argv the poller is given, assembled here from the validated request. The option names are
// the poller's (`--pr`, `--since`); nothing else is passed, so a poller flag this adapter does
// not know about cannot be reached through it.
export function pollerArguments(request: WatchRequest): string[] {
	const args = ["--pr", String(request.pr)];
	if (request.since !== undefined) args.push("--since", request.since);
	return args;
}
