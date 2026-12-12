import { expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

// The legacy pr-watch extension was retired and archived in `t3ta/dotomp-archive`.
// This gate ensures the legacy extension is not accidentally reintroduced at its
// old placement under `agent/extensions`, where omp would auto-load it.
//
// What is deliberately NOT asserted is that `agent/extensions` is empty: the
// replacement `pr-watch-monitor` adapter and any future extensions live there.
const repoRoot = resolve(import.meta.dir, "..", "..");
const extensionsDir = join(repoRoot, "agent", "extensions");

// The loader treats `<name>.ts` / `<name>.js` directly under extensions/ as an extension, so the
// old placement has to be checked with and without those suffixes, not just as a directory.
const OLD_PLACEMENT = ["pr-watch", "pr-watch.ts", "pr-watch.js"];

test("the retired pr-watch extension is not back at its old placement under agent/extensions", () => {
	// git does not track empty directories, so a fresh clone has no agent/extensions at all. That
	// satisfies the property rather than skipping the check.
	if (!existsSync(extensionsDir)) return;

	const names = new Set(readdirSync(extensionsDir));
	expect(OLD_PLACEMENT.filter(name => names.has(name))).toEqual([]);
});
