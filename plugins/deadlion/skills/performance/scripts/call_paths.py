#!/usr/bin/env python3
"""Report bounded cross-function rebuild paths in Rust sources.

A callback that pushes into a collection and a helper that later reads the whole
collection rebuild it per event. The call graph is bounded, so a missing finding
is never presented as proof that the path is cheap.
"""

import json
import re
import subprocess
import sys
from collections import deque
from pathlib import Path

LIMITS = {"depth": 4, "nodes": 64, "seconds": 60}
RULE = "dl-rust-cross-function-rebuild"

RULES = """id: dl-method
language: Rust
rule:
  any:
    - pattern: fn $NAME(&mut self, $$$ARGS) { $$$BODY }
    - pattern: fn $NAME(&mut self) { $$BODY }
    - pattern: fn $NAME(&self, $$ARGS) { $$BODY }
    - pattern: fn $NAME(&self) { $$BODY }
---
id: dl-call
language: Rust
rule:
  pattern: $RECV.$METHOD($$$ARGS)
"""

PUSH = re.compile(r"self\.(\w+)\.push\(")
READS = (
    re.compile(r"for\s+[\w\s,()&*]+?\s+in\s+&self\.(\w+)"),
    re.compile(r"self\.(\w+)\.clone\("),
    re.compile(r"self\.(\w+)\.iter\("),
    # A full collection borrowed by another helper is a candidate for measurement.
    re.compile(r"\b\w+\(\s*&self\.(\w+)\b"),
)
SELF_CALL = re.compile(r"self\.(\w+)\(")


def matches(files):
    result = subprocess.run(
        ["ast-grep", "scan", "--inline-rules", RULES, "--json=stream", "--", *files],
        capture_output=True,
        text=True,
        timeout=LIMITS["seconds"],
    )
    if result.returncode not in (0, 1):
        raise ValueError(result.stderr.strip() or "ast-grep failed")
    return [json.loads(line) for line in result.stdout.splitlines() if line.strip()]


def summaries(files):
    found = matches(files)
    methods = []
    for item in found:
        if item["ruleId"] != "dl-method":
            continue
        meta = item.get("metaVariables", {})
        name = (meta.get("single", {}).get("NAME") or {}).get("text")
        if not name:
            continue
        body = item.get("text", "")
        methods.append(
            dict(
                file=item["file"],
                symbol=name,
                line=item["range"]["start"]["line"] + 1,
                start=item["range"]["start"]["line"],
                end=item["range"]["end"]["line"],
                pushes=sorted(set(PUSH.findall(body))),
                full_reads=sorted({read for pattern in READS for read in pattern.findall(body)}),
                calls=sorted(set(SELF_CALL.findall(body))),
            )
        )
    for item in found:
        if item["ruleId"] != "dl-call":
            continue
        single = item.get("metaVariables", {}).get("single", {})
        method = (single.get("METHOD") or {}).get("text")
        if (single.get("RECV") or {}).get("text") != "self":
            continue
        line = item["range"]["start"]["line"]
        owners = [row for row in methods if row["file"] == item["file"] and row["start"] <= line <= row["end"]]
        if method and owners:
            innermost = max(owners, key=lambda row: row["start"])
            if method not in innermost["calls"]:
                innermost["calls"].append(method)
    return methods


def findings(methods):
    by_name = {}
    for method in methods:
        by_name.setdefault(method["symbol"], []).append(method)
    report, truncated = [], False
    for method in methods:
        for collection in method["pushes"]:
            queue = deque((call, 0) for call in method["calls"])
            visited, nodes, matched = set(), 0, False
            while queue and not matched:
                name, depth = queue.popleft()
                if (name, depth) in visited:
                    continue
                visited.add((name, depth))
                nodes += 1
                if nodes > LIMITS["nodes"]:
                    truncated = True
                    break
                targets = by_name.get(name)
                if not targets:
                    continue
                if len(targets) != 1:
                    truncated = True
                    continue
                for target in targets:
                    if target is method:
                        continue
                    if collection in target["full_reads"]:
                        matched = True
                        report.append(
                            dict(
                                file=method["file"],
                                line=method["line"],
                                rule=RULE,
                                collection=collection,
                                via=target["symbol"],
                                growth=dict(operation="rebuild", collection=collection, boundary="callback"),
                            )
                        )
                        break
                    if depth + 1 < LIMITS["depth"]:
                        queue.extend((call, depth + 1) for call in target["calls"])
                    elif target["calls"]:
                        truncated = True
    unique, seen = [], set()
    for row in report:
        key = (row["file"], row["line"], row["collection"])
        if key in seen:
            continue
        seen.add(key)
        unique.append(row)
    return unique, truncated


def main(argv):
    arguments = argv[1:]
    summaries_only = "--summaries" in arguments
    arguments = [item for item in arguments if item != "--summaries"]
    if len(arguments) < 2:
        raise ValueError("usage: call_paths.py [--summaries] <root> <file...>")
    root = Path(arguments[0])
    files = [str(Path(item)) for item in arguments[1:] if str(item).endswith(".rs")]
    if not files:
        print(json.dumps(dict(status="CHECKED", findings=[], truncated=False)))
        return 0
    for item in files:
        if not (root / item).exists() and not Path(item).is_file():
            raise ValueError(f"missing Rust source: {item}")
    rows = summaries(files)
    report, truncated = findings(rows)
    payload = dict(status="CHECKED", findings=report, truncated=truncated)
    if summaries_only:
        payload["summaries"] = rows
    print(json.dumps(payload))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv))
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError) as error:
        print(json.dumps(dict(status="NOT VERIFIED", reason=str(error))))
        sys.exit(2)
