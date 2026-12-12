import { expect, test } from "bun:test";
import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LAUNCHER_RELATIVE_PATH, pollerArguments, resolveLauncher, validateRequest } from "./launcher";

// A fake home whose skills directory this test controls: the resolver is told where "home" is, so
// nothing here reads or depends on the machine's real ~/.agents.
function fakeHome(): string {
	return realpathSync(mkdtempSync(join(tmpdir(), "pr-watch-monitor-home-")));
}

async function placeLauncher(home: string, root: string, mode: number): Promise<string> {
	const path = join(home, root, LAUNCHER_RELATIVE_PATH);
	await mkdir(join(path, ".."), { recursive: true });
	await writeFile(path, "#!/usr/bin/env bash\nexit 0\n");
	await chmod(path, mode);
	return path;
}

test("only the canonical shared-skills root is eligible", async () => {
	const home = fakeHome();
	const primary = join(home, ".agents", LAUNCHER_RELATIVE_PATH);

	// An executable legacy copy must never be selected when the canonical path is absent.
	const legacy = await placeLauncher(home, ".claude", 0o755);
	const absent = await resolveLauncher(home);
	expect(absent.ok).toBe(false);
	if (!absent.ok) expect(absent.reason).toContain(primary);

	// The canonical path is selected once it is available, regardless of the legacy copy.
	await placeLauncher(home, ".agents", 0o755);
	expect(await resolveLauncher(home)).toEqual({ ok: true, path: primary });
	expect(legacy).not.toBe(primary);

});

test("a missing canonical launcher names the only path, and one that cannot be executed is reported as that", async () => {
	// Nothing installed: the reason has to say where the canonical path was inspected.
	const empty = fakeHome();
	const missing = await resolveLauncher(empty);
	expect(missing.ok).toBe(false);
	if (!missing.ok) {
		expect(missing.reason).toContain(join(empty, ".agents", LAUNCHER_RELATIVE_PATH));
	}

	// Installed but not executable. Spawning it would fail with a bare EACCES that names neither
	// root, so the resolver has to say which file and why -- and it must NOT silently fall through
	// to the other root, which would report "not installed" for a launcher that is installed.
	const home = fakeHome();
	const path = await placeLauncher(home, ".agents", 0o644);
	const refused = await resolveLauncher(home);
	expect(refused.ok).toBe(false);
	if (!refused.ok) {
		expect(refused.reason).toContain(path);
		expect(refused.reason).toContain("not executable");
	}
});

test("only a checkout, a PR number and an instant are accepted, and they are checked", () => {
	expect(validateRequest({ cwd: "/repo", pr: 12 })).toEqual({ ok: true, request: { cwd: "/repo", pr: 12 } });
	expect(validateRequest({ cwd: "/repo", pr: 12, since: "2026-09-09T09:28:33Z" })).toEqual({
		ok: true,
		request: { cwd: "/repo", pr: 12, since: "2026-09-09T09:28:33Z" },
	});
	expect(validateRequest({ cwd: "/repo", pr: 12, since: "2024-02-29T00:00:00Z" })).toEqual({
		ok: true,
		request: { cwd: "/repo", pr: 12, since: "2024-02-29T00:00:00Z" },
	});

	// Each of these reaches a subprocess argument if it is not refused here.
	for (const [input, expected] of [
		[{ cwd: "relative/path", pr: 1 }, "absolute"],
		[{ cwd: "", pr: 1 }, "non-empty"],
		[{ cwd: "/repo", pr: 0 }, "positive integer"],
		[{ cwd: "/repo", pr: -3 }, "positive integer"],
		[{ cwd: "/repo", pr: 1.5 }, "positive integer"],
		[{ cwd: "/repo", pr: "12" }, "positive integer"],
		[{ cwd: "/repo", pr: 1, since: "yesterday" }, "ISO 8601"],
		[{ cwd: "/repo", pr: 1, since: "2026-09-09" }, "ISO 8601"],
		[{ cwd: "/repo", pr: 1, since: "2026-99-99T29:00:00Z" }, "ISO 8601"],
		[{ cwd: "/repo", pr: 1, since: "2026-02-31T00:00:00Z" }, "ISO 8601"],
		[{ cwd: "/repo", pr: 1, since: "2026-02-29T00:00:00Z" }, "ISO 8601"],
		[{ cwd: "/repo", pr: 1, since: "2026-01-01T23:59:60Z" }, "ISO 8601"],
		// A value that would carry a second option into the argv if it were interpolated rather
		// than passed as one argument.
		[{ cwd: "/repo", pr: 1, since: "2026-09-09T09:28:33Z --pr 999" }, "ISO 8601"],
	] as const) {
		const result = validateRequest(input as Record<string, unknown>);
		expect(result.ok, JSON.stringify(input)).toBe(false);
		if (!result.ok) expect(result.reason, JSON.stringify(input)).toContain(expected);
	}
});

test("the poller's argv is assembled here and carries nothing else", () => {
	expect(pollerArguments({ cwd: "/repo", pr: 7 })).toEqual(["--pr", "7"]);
	expect(pollerArguments({ cwd: "/repo", pr: 7, since: "2026-09-09T09:28:33Z" })).toEqual(["--pr", "7", "--since", "2026-09-09T09:28:33Z"]);
});

test("a non-executable canonical launcher is reported without consulting the legacy root", async () => {
	const home = fakeHome();
	const primary = await placeLauncher(home, ".agents", 0o644);
	const legacy = await placeLauncher(home, ".claude", 0o755);
	const refused = await resolveLauncher(home);
	expect(refused.ok).toBe(false);
	if (!refused.ok) {
		expect(refused.reason).toContain(primary);
		expect(refused.reason).toContain("not executable");
		expect(refused.reason).not.toContain(legacy);
	}
});

test("a canonical launcher stat error is reported without consulting the legacy root", async () => {
	const home = fakeHome();
	const primary = join(home, ".agents", LAUNCHER_RELATIVE_PATH);
	await mkdir(join(primary, ".."), { recursive: true });
	await symlink(primary, primary);
	const legacy = await placeLauncher(home, ".claude", 0o755);

	const refused = await resolveLauncher(home);
	expect(refused.ok).toBe(false);
	if (!refused.ok) {
		expect(refused.reason).toContain(primary);
		expect(refused.reason).toContain("ELOOP");
		expect(refused.reason).not.toContain(legacy);
	}
});

test("a dangling canonical launcher is reported without consulting the legacy root", async () => {
	const home = fakeHome();
	const primary = join(home, ".agents", LAUNCHER_RELATIVE_PATH);
	await mkdir(join(primary, ".."), { recursive: true });
	await symlink(join(home, "missing-poller.sh"), primary);
	const legacy = await placeLauncher(home, ".claude", 0o755);

	const refused = await resolveLauncher(home);
	expect(refused.ok).toBe(false);
	if (!refused.ok) {
		expect(refused.reason).toContain(primary);
		expect(refused.reason).toContain("ENOENT");
		expect(refused.reason).not.toContain(legacy);
	}
});

test("a healthy canonical symlink is used", async () => {
	const home = fakeHome();
	const primary = join(home, ".agents", LAUNCHER_RELATIVE_PATH);
	const target = join(home, "managed-poller.sh");
	await writeFile(target, "#!/usr/bin/env bash\nexit 0\n");
	await chmod(target, 0o755);
	await mkdir(join(primary, ".."), { recursive: true });
	await symlink(target, primary);

	expect(await resolveLauncher(home)).toEqual({ ok: true, path: primary });
});

test("a dangling canonical ancestor is reported without consulting the legacy root", async () => {
	const home = fakeHome();
	const primary = join(home, ".agents", LAUNCHER_RELATIVE_PATH);
	await symlink(join(home, "missing-agents"), join(home, ".agents"));
	const legacy = await placeLauncher(home, ".claude", 0o755);

	const refused = await resolveLauncher(home);
	expect(refused.ok).toBe(false);
	if (!refused.ok) {
		expect(refused.reason).toContain(primary);
		expect(refused.reason).toContain("ENOENT");
		expect(refused.reason).not.toContain(legacy);
	}
});
