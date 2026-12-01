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
  kind: function_item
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
)
SELF_CALL = re.compile(r"self\.(\w+)\(")
BORROW_CALL = re.compile(r"\b(\w+)\s*\(\s*&self\.(\w+)\b")
FUNC = re.compile(r"\bfn\s+(\w+)\s*(?:<[^{}]*?>)?\s*\(([^)]*)\)")
PARAM = re.compile(r"\b(\w+)\s*:")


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
        body = item.get("text", "")
        signature = FUNC.search(body)
        if not signature:
            continue
        name, params = signature.groups()
        arguments = PARAM.findall(params)
        reads = [arg for arg in arguments if re.search(
            r"\b" + re.escape(arg) + r"\s*\.(?:iter|chars|bytes|clone|values|keys)\s*\(", body) or
            re.search(r"\bin\s+&?(?:mut\s+)?" + re.escape(arg) + r"\b", body)]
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
                arguments=arguments, argument_reads=reads,
                borrows=BORROW_CALL.findall(body),
                trial_calls=re.findall(r"\b(\w+)\s*\(\s*(\w+)(?:\s*,\s*(\w+))?\s*\)", body)
                    if re.search(r"\bfor\b", body) else [],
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
                    borrowed = any(field == collection and len(by_name.get(callee, [])) == 1 and
                        by_name[callee][0]["arguments"] and
                        by_name[callee][0]["arguments"][0] in by_name[callee][0]["argument_reads"]
                        for callee, field in target.get("borrows", []))
                    if collection in target["full_reads"] or borrowed:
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
    for method in methods:
        for callee, first, second in method.get("trial_calls", []):
            targets = by_name.get(callee, [])
            if len(targets) != 1 or targets[0] is method:
                continue
            target = targets[0]
            args = [first, second]
            for ordinal, formal in enumerate(target.get("arguments", [])[:2]):
                if args[ordinal] and formal in target["argument_reads"] and args[ordinal] in method["arguments"]:
                    report.append(dict(file=method["file"], line=method["line"],
                        rule="dl-rust-cross-function-objective", collection=args[ordinal], via=callee,
                        growth=dict(operation="recompute", collection=args[ordinal], boundary="trial")))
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
