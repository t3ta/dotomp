#!/usr/bin/env python3
"""Check a bun test JUnit report for exactly the skips CI expects.

agent/extensions/pr-watch-monitor/integration.test.ts runs the shared pr-watch
skill's real poller and skips its three tests when the skill is not installed
at ~/.agents/skills (integration.test.ts, `installed`). CI runs the tests with
an empty HOME, so those three skips are expected on every OS. A skip that is not
one of those -- a renamed test, a new platform gate, a duplicate, a same-named
test in another file -- hides an unexecuted test, so this exits non-zero on any
difference between the report and the expected multiset of (file, name) pairs.
An expected skip that did not happen is reported too: it means the test ran for
a reason this file does not know about, or was renamed.

Emptying EXPECTED is how CI moves to "no skips at all" once the skill is
checked out on the runner.
"""

# Annotations are not evaluated at import time, so the `X | None` spelling below does not bind
# this file to Python 3.10; the runner's own python3 is used without a setup step, and its
# version is checked explicitly at the top of main() rather than surfacing as a SyntaxError.
from __future__ import annotations

import argparse
import posixpath
import re
import sys
import xml.etree.ElementTree as ET
from collections import Counter

MIN_PYTHON = (3, 8)

INTEGRATION_TEST_FILE = "agent/extensions/pr-watch-monitor/integration.test.ts"

# The three tests behind `test.skipIf(!installed)` in integration.test.ts.
INTEGRATION_TESTS = [
	"the real launcher runs, its dependencies resolve, and a dependency failure reaches the user with the exit code and stderr that caused it",
	"with its API root contained on localhost the real poller polls, and its lines arrive in the adapter's event shape",
	"the stub refuses the poller's only write rather than letting it through",
]

EXPECTED: Counter[tuple[str, str]] = Counter({(INTEGRATION_TEST_FILE, name): 1 for name in INTEGRATION_TESTS})

EXIT_MISMATCH = 1
EXIT_XML = 2


def normalize(file: str | None, root: str) -> str:
	"""Normalize the report's path spelling without accepting a different file."""
	path = posixpath.normpath(file or "")
	prefix = posixpath.normpath(root) + "/"
	if path.startswith(prefix):
		path = path[len(prefix):]
	return path


def skipped_pairs(root: ET.Element, repo_root: str) -> Counter[tuple[str, str]]:
	found: Counter[tuple[str, str]] = Counter()
	for testcase in root.iter("testcase"):
		if testcase.find("skipped") is None:
			continue
		found[(normalize(testcase.get("file"), repo_root), testcase.get("name") or "")] += 1
	return found


def main() -> int:
	if sys.version_info < MIN_PYTHON:
		print(f"check_skips.py needs Python {'.'.join(map(str, MIN_PYTHON))}+, found {sys.version.split()[0]}", file=sys.stderr)
		return EXIT_XML
	parser = argparse.ArgumentParser(description=__doc__)
	parser.add_argument("--root", default=".", help="repository root to relativize absolute file paths against")
	parser.add_argument("report", help="JUnit XML written by bun test")
	args = parser.parse_args()

	# The report is tool output parsed with the standard library only: no DTD or
	# entity belongs in it, and refusing one keeps entity expansion (XXE, billion
	# laughs) out of the picture rather than relying on the parser's defenses.
	# The whole file is read once and that exact byte string is both scanned and
	# parsed, so a declaration hidden past any prefix is still caught and the
	# check and the parse cannot see two different files.
	try:
		with open(args.report, "rb") as report:
			data = report.read()
	except OSError as error:
		print(f"cannot read the JUnit report {args.report}: {error}", file=sys.stderr)
		return EXIT_XML
	# The declaration scan below is a byte scan for ASCII text, which is only sound when the
	# document is ASCII-compatible. A UTF-16 report (BOM or NUL bytes), a non-UTF-8 encoding
	# declaration, or bytes that are not valid UTF-8 would let a declaration hide from that
	# scan while the parser still honors it, so those are refused before anything is scanned.
	# bun writes UTF-8 with a UTF-8 declaration; nothing else is expected here.
	if data.startswith((b"\xff\xfe", b"\xfe\xff")) or b"\x00" in data:
		print(f"the JUnit report {args.report} is not UTF-8 (UTF-16 BOM or NUL bytes); refusing it", file=sys.stderr)
		return EXIT_XML
	declared = re.match(rb"^(?:\xef\xbb\xbf)?\s*<\?xml[^>]*?encoding\s*=\s*[\"']([^\"']+)[\"']", data)
	if declared is not None and declared.group(1).lower() not in (b"utf-8", b"utf8"):
		print(f"the JUnit report {args.report} declares encoding {declared.group(1).decode('ascii', 'replace')!r}; only UTF-8 is accepted", file=sys.stderr)
		return EXIT_XML
	try:
		data.decode("utf-8")
	except UnicodeDecodeError as error:
		print(f"the JUnit report {args.report} is not valid UTF-8: {error}", file=sys.stderr)
		return EXIT_XML
	if b"<!DOCTYPE" in data or b"<!ENTITY" in data:
		print(f"the JUnit report {args.report} carries a DTD or entity declaration; refusing it", file=sys.stderr)
		return EXIT_XML

	try:
		root = ET.fromstring(data)
	except ET.ParseError as error:
		print(f"cannot parse the JUnit report {args.report}: {error}", file=sys.stderr)
		return EXIT_XML

	actual = skipped_pairs(root, args.root)
	print(f"skipped tests in {args.report}:")
	for (file, name), count in sorted(actual.items()):
		print(f"  {count}x {file}: {name}")
	if actual == EXPECTED:
		print(f"matches the {sum(EXPECTED.values())} expected skip(s)")
		return 0

	unexpected = actual - EXPECTED
	missing = EXPECTED - actual
	if unexpected:
		print("unexpected skips (the count also catches duplicates and same-named tests in other files):", file=sys.stderr)
		for (file, name), count in sorted(unexpected.items()):
			print(f"  {count}x {file}: {name}", file=sys.stderr)
	if missing:
		print("expected skips that did not happen (renamed, or now running for another reason?):", file=sys.stderr)
		for (file, name), count in sorted(missing.items()):
			print(f"  {count}x {file}: {name}", file=sys.stderr)
	return EXIT_MISMATCH


if __name__ == "__main__":
	sys.exit(main())
