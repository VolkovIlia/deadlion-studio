#!/usr/bin/env python3
"""Report bounded cross-function rebuild paths in Rust sources.

A callback that pushes into a collection and a helper that later reads the whole
collection rebuild it per event. The call graph is bounded, so a missing finding
is never presented as proof that the path is cheap.
"""

import json
import os
import re
import subprocess
import sys
from collections import deque
from pathlib import Path

LIMITS = {"depth": 4, "nodes": 64, "seconds": 60, "context_files": 128, "context_bytes": 4 << 20}
RULE = "dl-rust-cross-function-rebuild"

RULES = """id: dl-method
language: Rust
rule:
  kind: function_item
---
id: dl-call
language: Rust
rule:
  pattern: $RECV.$METHOD($$ARGS)
---
id: dl-trial-loop
language: Rust
rule:
  kind: for_expression
"""

PUSH = re.compile(r"self\.(\w+)\.(?:push|push_str|insert|insert_str|append|extend|extend_from_slice)\s*\(")
READS = (
    re.compile(r"for\s+[\w\s,()&*]+?\s+in\s+&self\.(\w+)"),
    re.compile(r"self\.(\w+)\.clone\("),
    re.compile(r"self\.(\w+)\.(?:iter|chars|bytes|values|keys)\s*\([^)]*\)\s*\.(?:collect|count|sum|fold|for_each|try_fold|all|any)(?:::\s*<[^>]+>)?\s*\("),
    re.compile(r"for\s+[\w\s,()&*]+?\s+in\s+self\.(\w+)\.(?:iter|chars|bytes|values|keys)\s*\("),
)
SELF_CALL = re.compile(r"self\.(\w+)\(")
BORROW_CALL = re.compile(r"\b(\w+)\s*\(\s*&self\.(\w+)\b")
FUNC = re.compile(r"\bfn\s+(\w+)\s*(?:<[^{}]*?>)?\s*\(([^)]*)\)")
PARAM = re.compile(r"\b(\w+)\s*:(?!:)")
RESET = re.compile(r"self\.(\w+)\.(?:clear|truncate)\s*\(")
TRIAL = re.compile(r"\b(\w+)\s*\(\s*(\w+)(?:\s*,\s*(\w+))?\s*\)")
CONSTANT_LOOP = re.compile(r"^for\b[^{}]*?\bin\s+\d+\s*\.\.=?(?:\s*)\d+\s*\{")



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


def project_context(root, requested):
    """Bounded tracked Rust context; never walk build outputs or symlinked trees."""
    requested = [Path(p).resolve() for p in requested]
    probe = subprocess.run(["git", "-C", str(root), "rev-parse", "--show-toplevel"],
                           capture_output=True, text=True, timeout=3)
    if probe.returncode:
        return [str(p) for p in requested], False
    root = Path(probe.stdout.strip()).resolve()
    listing = subprocess.check_output(["git", "-C", str(root), "ls-files", "-z", "--", "*.rs"], timeout=3)
    paths = [root / os.fsdecode(p) for p in listing.split(b"\0") if p]
    chosen = set(requested)
    total = sum(p.stat().st_size for p in requested)
    truncated = False
    # Prefer files in the nearest directories, then other workspace crates.
    def distance(path):
        return min(len(path.parts) + len(p.parts) -
                   2*len(Path(os.path.commonpath([path, p])).parts) for p in requested)
    for path in sorted(set(paths)-chosen, key=lambda p: (distance(p), str(p))):
        if not path.is_file() or path.resolve() != path:
            continue
        size = path.stat().st_size
        if len(chosen) >= LIMITS["context_files"] or total + size > LIMITS["context_bytes"]:
            truncated = True
            continue
        chosen.add(path)
        total += size
    return list(map(str, sorted(chosen))), truncated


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
                pushes=sorted(set(PUSH.findall(body)) - set(RESET.findall(body))),
                full_reads=sorted({read for pattern in READS for read in pattern.findall(body)}),
                calls=sorted(set(SELF_CALL.findall(body))),
                arguments=arguments, argument_reads=reads,
                borrows=BORROW_CALL.findall(body),
                trial_calls=[],
            )
        )
    for item in found:
        if item["ruleId"] == "dl-trial-loop":
            body = item.get("text", "")
            if not CONSTANT_LOOP.search(body):
                line = item["range"]["start"]["line"]
                owners = [row for row in methods if row["file"] == item["file"] and row["start"] <= line <= row["end"]]
                if owners:
                    max(owners, key=lambda row: row["start"])["trial_calls"].extend(TRIAL.findall(body))
            continue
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


def finding(method, target, collection, operation, boundary, witness):
    return dict(file=method["file"], line=method["line"], symbol=method["symbol"],
                rule=RULE if operation == "rebuild" else "dl-rust-cross-function-objective",
                collection=collection, via=target["symbol"],
                related_files=sorted({row["file"] for row in witness}),
                witness=[{"file": row["file"], "symbol": row["symbol"]} for row in witness],
                growth=dict(operation=operation, collection=collection, boundary=boundary))


def findings(methods):
    by_name = {}
    for method in methods:
        by_name.setdefault(method["symbol"], []).append(method)
    report, truncated = [], False
    for method in methods:
        for collection in method["pushes"]:
            queue = deque([(method, [method], 0)])
            visited, nodes = set(), 0
            while queue:
                target, witness, depth = queue.popleft()
                key = (target["file"], target["start"])
                if key in visited:
                    continue
                visited.add(key)
                nodes += 1
                if nodes > LIMITS["nodes"]:
                    truncated = True
                    break
                borrowed = []
                for callee, field in target.get("borrows", []):
                    targets = by_name.get(callee, [])
                    if field == collection and len(targets) == 1 and targets[0]["arguments"] and targets[0]["arguments"][0] in targets[0]["argument_reads"]:
                        borrowed.append(targets[0])
                if collection in target["full_reads"] or borrowed:
                    report.append(finding(method, target, collection, "rebuild", "callback",
                                          witness + borrowed))
                    break
                if depth >= LIMITS["depth"]:
                    if target["calls"]:
                        truncated = True
                    continue
                for call in target["calls"]:
                    targets = by_name.get(call, [])
                    if len(targets) != 1:
                        truncated = True
                        continue
                    queue.append((targets[0], witness + [targets[0]], depth + 1))
    # A callback may read/clone the full field itself, then grow it through
    # a delegated insertion. Find that direction of the call path as well.
    for method in methods:
        for collection in set(method["full_reads"]) - set(method["pushes"]):
            queue = deque([(method, [method], 0)])
            visited = set()
            while queue:
                target, witness, depth = queue.popleft()
                key = (target["file"], target["start"])
                if key in visited:
                    continue
                visited.add(key)
                if len(visited) > LIMITS["nodes"]:
                    truncated = True
                    break
                if collection in target["pushes"]:
                    report.append(finding(method, target, collection, "rebuild", "callback", witness))
                    break
                if depth >= LIMITS["depth"]:
                    if target["calls"]:
                        truncated = True
                    continue
                for call in target["calls"]:
                    targets = by_name.get(call, [])
                    if len(targets) != 1:
                        truncated = True
                        continue
                    queue.append((targets[0], witness + [targets[0]], depth + 1))
    for method in methods:
        for callee, first, second in method.get("trial_calls", []):
            targets = by_name.get(callee, [])
            if len(targets) != 1 or targets[0] is method:
                continue
            target = targets[0]
            args = [first, second]
            for ordinal, formal in enumerate(target.get("arguments", [])[:2]):
                if args[ordinal] and formal in target["argument_reads"] and args[ordinal] in method["arguments"]:
                    report.append(finding(method, target, args[ordinal], "recompute", "trial", [method, target]))
    unique, seen = [], set()
    for row in report:
        key = (row["file"], row["line"], row["collection"], row["rule"])
        if key in seen:
            continue
        seen.add(key)
        unique.append(row)
    return unique, truncated


def main(argv):
    arguments = argv[1:]
    summaries_only = "--summaries" in arguments
    context = "--context" in arguments
    arguments = [item for item in arguments if item not in ("--summaries", "--context")]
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
    requested = {Path(p).resolve() for p in files}
    expanded, context_truncated = project_context(root, files) if context else (files, False)
    rows = summaries(expanded)
    report, truncated = findings(rows)
    if context:
        report = [row for row in report if any(Path(p).resolve() in requested for p in row["related_files"])]
    payload = dict(status="CHECKED", findings=report, truncated=truncated or context_truncated)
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
