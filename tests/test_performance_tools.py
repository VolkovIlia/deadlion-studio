import json
import os
from pathlib import Path
import runpy
import subprocess
import sys

import pytest


TOOLS = Path(__file__).resolve().parents[1] / "plugins/deadlion/skills/performance/scripts"


def run_tool(name, *args, **kwargs):
    result = subprocess.run([sys.executable, TOOLS / name, *args], capture_output=True,
                            text=True, **kwargs)
    return result.returncode, json.loads(result.stdout)


@pytest.mark.parametrize(("values", "expected"), [
    ([0.7] * 16, "VERIFIED"),
    ([1.3] * 16, "PERFORMANCE REGRESSION"),
    ([0.5, 1.5] * 8, "INCONCLUSIVE"),
])
def test_paired_interval(values, expected):
    compare = runpy.run_path(str(TOOLS / "dl-perf"))["compare"]
    assert compare([(100, 100 * v) for v in values], 0.1)["status"] == expected


def test_wrong_output(tmp_path):
    data = tmp_path / "answer"
    data.write_bytes(b"0.99999999\n")
    code, report = run_tool("dl-perf", "--baseline", "cat", "--candidate", "echo 1.0",
                            "--input", data, "--expected", data, "--build", "native",
                            "--tolerance", ".05")
    assert (code, report["status"], report["wall_ns"]) == (2, "NOT VERIFIED", [])


def test_python_diagnostics(tmp_path):
    target = tmp_path / "loops.py"
    target.write_text("def f(mapping):\n    for key, value in mapping.items():\n        print(value)\n")
    code, report = run_tool("dl-analyze", "--json", target)
    assert code == 0
    assert [(d["rule"], d["line"]) for d in report["diagnostics"]] == [("PERF102", 2)]


def test_dense_output_no_warning(tmp_path):
    target = tmp_path / "pairs.py"
    target.write_text("def pairs(xs):\n    for x in xs:\n        for y in xs:\n            yield x, y\n")
    code, report = run_tool("dl-analyze", "--json", target)
    assert (code, report["diagnostics"]) == (0, [])


def test_missing_analyzer(tmp_path):
    target = tmp_path / "empty.py"
    target.touch()
    code, report = run_tool("dl-analyze", "--json", target, env={**os.environ, "PATH": ""})
    assert (code, report["status"]) == (2, "NOT VERIFIED")


def test_incomplete_contract(tmp_path):
    contract = tmp_path / "contract.json"
    contract.write_text('{"mode":"Performance"}')
    code, report = run_tool("dl-contract", contract)
    assert code == 2
    assert "invariant" in report["reason"]


def test_broken_analyzer(tmp_path):
    analyzer = tmp_path / "ruff"
    analyzer.write_text("#!/bin/sh\necho 'garbled output'\n")
    analyzer.chmod(0o755)
    target = tmp_path / "empty.py"
    target.touch()
    code, report = run_tool("dl-analyze", "--json", target, env={**os.environ, "PATH": str(tmp_path)})
    assert (code, report["status"]) == (2, "NOT VERIFIED")


def test_changed_scan_observes_shell_edit(tmp_path):
    subprocess.run(["git", "init", "-q", tmp_path], check=True)
    subprocess.run(["git", "-c", "user.name=test", "-c", "user.email=test@example.invalid",
                    "commit", "--allow-empty", "-qm", "base"], cwd=tmp_path, check=True)
    (tmp_path / "new.py").write_text("for key,val in table.items():\n    print(val)\n")
    code, report = run_tool("dl-analyze", "--changed", "--json", cwd=tmp_path)
    assert code == 0
    assert report["diagnostics"][0]["rule"] == "PERF102"


def test_syntax_error_is_unverified(tmp_path):
    target = tmp_path / "bad.py"
    target.write_text("def invalid(:\n")
    code, report = run_tool("dl-analyze", "--json", target)
    assert (code, report["status"]) == (2, "NOT VERIFIED")


def test_cache_invalidates_same_length_same_mtime(tmp_path):
    path = tmp_path / "loop.py"
    cache = tmp_path / "cache"
    path.write_text("for k,v in tab.items():\n print(k,v)\n")
    before = path.stat()
    flags = ("--json", "--cache-dir", cache, path)
    assert run_tool("dl-analyze", *flags)[1]["diagnostics"] == []
    assert len(list(cache.glob("*.clean"))) == 1
    path.write_text("for k,v in tab.items():\n print(  v)\n")
    os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns))
    assert path.stat().st_size == before.st_size
    assert run_tool("dl-analyze", *flags)[1]["diagnostics"][0]["rule"] == "PERF102"


def test_pareto_preserves_tradeoffs(tmp_path):
    path = tmp_path / "trials.json"
    rows = {"fast": (1, 3), "small": (2, 1), "dominated": (2, 3), "wrong": (0, 0)}
    path.write_text(json.dumps(dict(directions=dict(time="min", bytes="min"), candidates={
        name: dict(status="NOT VERIFIED" if name == "wrong" else "VERIFIED",
                   metrics=dict(time=t, bytes=b)) for name, (t, b) in rows.items()
    })))
    code, report = run_tool("dl-perf", "frontier", path)
    assert code == 0
    assert set(report["frontier"]) == {"fast", "small"}
    assert report["rejected"] == {"wrong": "NOT VERIFIED"}


@pytest.mark.skipif(not Path("/usr/bin/time").exists(), reason="GNU time required")
def test_memory_ceiling_distinguishes_retention_and_reuse():
    flags = ("--max", "peak_rss_kib=45000", "resources", "--", sys.executable, "-c")
    code, retained = run_tool("dl-profile", *flags, "items=[bytearray(1024*1024) for _ in range(64)]")
    assert (code, retained["exceeded"]) == (1, ["peak_rss_kib"])
    code, reused = run_tool("dl-profile", *flags, "buf=bytearray(1024*1024)\nfor i in range(64): buf[0]=i")
    assert (code, reused["exceeded"]) == (0, [])


def test_structural_complexity_is_informational(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(TOOLS))
    scan = runpy.run_path(str(TOOLS / "dl-analyze"))["inspect"]
    source = tmp_path / "branches.py"
    source.write_text("def f(x, y):\n    if x:\n        if y:\n            return 1\n")
    assert [(d["rule"], d["severity"]) for d in scan(["--", source], deep=True)] == [("SIM102", "INFO")]
    source.write_text("def f(x):\n    if x:\n        return 1\n    return 0\n")
    assert list(scan(["--", source], deep=True)) == []


def test_experiment_budgets_persist(tmp_path):
    cls = runpy.run_path(str(TOOLS.parents[2] / "omp/experiment_budget.py"))["ExperimentBudget"]
    limits = dict(tokens=50, patience=2)
    event = dict(type="message_end", message=dict(role="assistant", usage=dict(totalTokens=26)))
    assert cls(tmp_path, limits).observe(event) is None
    assert "token budget" in cls(tmp_path, limits).observe(event)
    budget = cls(tmp_path, dict(tokens=0, patience=2))
    for i in range(2):
        assert budget.observe(dict(type="tool_execution_start", toolName="log_experiment",
                                   toolCallId=str(i), args=dict(status="discard"))) is None
        reason = budget.observe(dict(type="tool_execution_end", toolName="log_experiment",
                                     toolCallId=str(i), isError=False))
    assert reason == "no independently verified improvement"


def test_contract_gate_refuses_unmeasured_budget(tmp_path):
    source = TOOLS.parents[2] / "evals/indexed-membership/contract.json"
    record = json.loads(source.read_text())
    record["budget"]["unknown_metric"] = 1
    contract = tmp_path / "contract.json"
    contract.write_text(json.dumps(record))
    code, report = run_tool("dl-perf-gate", contract)
    assert (code, report["status"]) == (2, "NOT VERIFIED")


def test_contract_gate_checks_current_candidate(tmp_path):
    source = TOOLS.parents[2] / "evals/indexed-membership/contract.json"
    record = json.loads(source.read_text())
    record["benchmark"] = dict(baseline=["cat"], candidate=["echo", "wrong"], expected="input")
    (tmp_path / "input").write_text("correct\n")
    contract = tmp_path / "contract.json"
    contract.write_text(json.dumps(record))
    code, report = run_tool("dl-perf-gate", contract)
    assert code == 2 and report["status"] == "NOT VERIFIED"
    assert "stdout" in report["reason"]


def test_gate_retains_approved_oracle_across_checkouts(tmp_path):
    source = TOOLS.parents[2] / "evals/indexed-membership"
    base = tmp_path / "approved"
    candidate = tmp_path / "candidate"
    base.mkdir()
    candidate.mkdir()
    for path in ("contract.json", "input", "expected", "scan.py"):
        (base / path).write_bytes((source / path).read_bytes())
    (candidate / "indexed.py").write_text('print("weakened")')
    (candidate / "expected").write_text("weakened\n")
    code, report = run_tool("dl-perf-gate", base / "contract.json", "--candidate-dir", candidate)
    assert code == 2 and "stdout" in report["reason"]


def test_required_provider_cap_stops_before_clone(tmp_path):
    workspace = tmp_path / "experiment"
    launcher = TOOLS.parents[2] / "omp/dl-evolve"
    result = subprocess.run([launcher, workspace, "--require-hard-token-cap"], capture_output=True)
    assert result.returncode and b"NOT VERIFIED" in result.stderr
    assert not workspace.exists()


def test_load_checks_every_response(tmp_path):
    expected = tmp_path / "fixture"
    expected.write_text("verified\n")
    flags = ("load", "--requests", "100", "--workers", "3", "--input", expected, "--expected", expected, "--")
    code, result = run_tool("dl-perf", *flags, "cat")
    assert code == 0 and result["requests"] == len(result["raw_latency_ns"]) == 100
    latency = result["latency_ns"]
    assert 0 < latency["p50"] <= latency["p95"] <= latency["p99"]
    code, result = run_tool("dl-perf", *flags, "echo", "incorrect")
    assert code != 0 and result["status"] == "NOT VERIFIED"

def test_gate_produces_measured_algorithmic_evidence(tmp_path):
    source = TOOLS.parents[2] / "evals/indexed-membership"
    contract = tmp_path / "contract.json"
    for path in ("contract.json", "input", "expected", "scan.py", "indexed.py"):
        (tmp_path / path).write_bytes((source / path).read_bytes())
    contract = tmp_path / "contract.json"
    code, report = run_tool("dl-perf-gate", contract)
    assert (code, report["status"]) == (0, "VERIFIED"), report
    assert report["input_sha256"] and report["median_ratio"] is not None

def claim_record(**overrides):
    record = {"mode": "Research", "problem": "Prefix and substring lookup cost", "input_dimensions": "n keys",
              "scale": "n up to 1e6", "distribution": "Uniform ASCII", "constraints": "Deterministic",
              "alternatives": [
                  {"algorithm": "prefix", "time": "O(k) per probe", "space": "O(n) trie",
                   "assumptions": "Bounded key length k"},
                  {"algorithm": "substring", "time": "O(nk)", "space": "O(n) suffixes",
                   "assumptions": "Suffix construction amortized"}],
              "choice": "prefix", "invariant": "Probe count matches hits", "oracle": "Exact hit count",
              "workload": "input", "build": "Same interpreter", "verify": "Run the gate",
              "computational_model": "Trie traversal cost", "lower_bound": "Omega(k) per probe",
              "budget": {"peak_rss_kib": 98304},
              "benchmark": {"baseline": ["cat", "input"], "candidate": ["cat", "expected"],
                            "expected": "expected"},
              "claims": [{"claim_id": "prefix-probe", "query_semantics": "exact prefix membership",
                          "variant": "prefix", "dimensions": ["n"], "cost_unit": "probe",
                          "fixed": {"key_length": 8}, "assumptions": ["Bounded key length"],
                          "preprocessing": "Build the trie once", "bound": "O(k) per probe",
                          "workload": "input"}]}
    record.update(overrides)
    return record


@pytest.mark.parametrize("mutate", [
    lambda claim: claim.pop("bound"),
    lambda claim: claim.update(dimensions=[]),
    lambda claim: claim.update(fixed={"key_length": float("inf")}),
    lambda claim: claim.update(assumptions=[]),
    lambda claim: claim.update(dimensions=["n", "n"]),
    lambda claim: claim.update(workload="../escape"),
])
def test_malformed_claims_are_rejected(tmp_path, mutate):
    record = claim_record()
    mutate(record["claims"][0])
    contract = tmp_path / "contract.json"
    contract.write_text(json.dumps(record))
    code, report = run_tool("dl-contract", contract)
    assert (code, report["status"]) == (2, "NOT VERIFIED")


def test_claims_require_a_research_contract(tmp_path):
    record = claim_record(mode="Performance")
    for key in ("computational_model", "lower_bound"):
        record.pop(key)
    contract = tmp_path / "contract.json"
    contract.write_text(json.dumps(record))
    code, report = run_tool("dl-contract", contract)
    assert code == 2 and "Research" in report["reason"]


def test_duplicate_claim_identities_are_rejected(tmp_path):
    record = claim_record()
    record["claims"].append(dict(record["claims"][0]))
    contract = tmp_path / "contract.json"
    contract.write_text(json.dumps(record))
    code, report = run_tool("dl-contract", contract)
    assert code == 2 and "duplicate claim_id" in report["reason"]


def test_fixed_size_workload_never_certifies_a_claim(tmp_path):
    source = TOOLS.parents[2] / "evals/indexed-membership"
    record = claim_record(budget={"peak_rss_kib": 98304})
    (tmp_path / "input").write_text("x\n")
    (tmp_path / "expected").write_text("x\n")
    record["benchmark"] = {"baseline": ["cat", "input"], "candidate": ["cat", "input"],
                           "expected": "expected"}
    contract = tmp_path / "contract.json"
    contract.write_text(json.dumps(record))
    code, report = run_tool("dl-perf-gate", contract)
    assert code == 0 and report["status"] == "VERIFIED", report
    assert report["claims"] == [{"claim_id": "prefix-probe", "status": "NOT VERIFIED"}]


def test_held_out_sweep_supports_a_matching_claim(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(TOOLS))
    claim_status = runpy.run_path(str(TOOLS / "scale_report.py"))["claim_status"]
    (tmp_path / "input").write_text("held-out\n")
    claim = claim_record()["claims"][0]
    evidence = {"status": "MEASURED", "correctness": "VERIFIED",
                "settings": {"dimensions": {"n": [10, 100, 1000]}},
                "trusted_inputs": {"input": __import__("hashlib").sha256(b"held-out\n").hexdigest()}}
    # A settings declaration without measured rows is not evidence.
    assert claim_status(claim, evidence, tmp_path) == "NOT VERIFIED"
    assert claim_status(claim, None, tmp_path) == "NOT VERIFIED"
    assert claim_status(claim, {**evidence, "status": "INCONCLUSIVE"}, tmp_path) == "NOT VERIFIED"
    assert claim_status(claim, {**evidence, "settings": {"dimensions": {"m": [1]}}}, tmp_path) == "NOT VERIFIED"
    assert claim_status(claim, {**evidence, "trusted_inputs": {"input": "0" * 64}}, tmp_path) == "NOT VERIFIED"
    (tmp_path / "derivation.md").write_text("Operator derivation\n")
    assert claim_status({**claim, "derivation": "derivation.md"}, None, tmp_path) == "NOT VERIFIED"


def test_changed_contract_child_preserves_error_and_rejects_false_success(monkeypatch):
    monkeypatch.syspath_prepend(str(TOOLS))
    from changed_contracts import child_evidence

    for stdout in ("", "null", "[]", "not JSON", "{}"):
        result = child_evidence(subprocess.CompletedProcess(
            [], 2, stdout, "tar: Cannot write: Disk quota exceeded"))
        assert result["status"] == "NOT VERIFIED"
        assert "Disk quota exceeded" in result["reason"]
    result = child_evidence(subprocess.CompletedProcess([], 2, '{"status":"VERIFIED"}', "EDQUOT"))
    assert result["status"] == "NOT VERIFIED"
    assert result["reason"] == "EDQUOT"
    result = child_evidence(subprocess.CompletedProcess([], 0, '{"status":"INCONCLUSIVE"}', ""))
    assert result["status"] == "INCONCLUSIVE"
    assert child_evidence(subprocess.CompletedProcess([], 0, '{"status":"VERIFIED"}', ""))["status"] == "VERIFIED"


def test_claims_use_actual_heldout_observations_per_distribution(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(TOOLS))
    from scale_report import claim_status

    workload = tmp_path / "input"
    workload.write_text("generator fixture")
    claim = claim_record()["claims"][0]
    claim.update(implementation="prefix", metric="reported_probes", model="linear",
                 fixed={}, required_max={"n": 18})
    settings = {"dimensions": {"n": list(range(1, 19))}, "distributions": ["uniform", "skewed"],
                "models": ["constant", "linear", "quadratic"], "model_tolerance": 1e-8}
    rows = [dict(implementation="prefix", phase="confirmation", distribution=dist,
                 dimensions={"n": n}, reported_probes=100+7*n)
            for dist in settings["distributions"] for n in range(1, 19) for _ in range(7)]
    evidence = dict(status="MEASURED", correctness="VERIFIED", complete=True, choice="prefix",
                    settings=settings, rows=rows,
                    trusted_inputs={"input": __import__("hashlib").sha256(workload.read_bytes()).hexdigest()})
    assert claim_status(claim, evidence, tmp_path) == "EMPIRICALLY SUPPORTED"
    assert claim_status({**claim, "required_max": {"n": 25000}}, evidence, tmp_path) == "NOT VERIFIED"
    assert claim_status({**claim, "fixed": {"L": 12}}, evidence, tmp_path) == "NOT VERIFIED"
    assert claim_status({**claim, "model": "quadratic"}, evidence, tmp_path) == "NOT VERIFIED"
    incomplete = {**evidence, "rows": [r for r in rows if r["distribution"] == "uniform"]}
    assert claim_status(claim, incomplete, tmp_path) == "NOT VERIFIED"
    assert claim_status(claim, {**evidence, "complete": False}, tmp_path) == "NOT VERIFIED"
    workload.write_text("changed")
    assert claim_status(claim, evidence, tmp_path) == "NOT VERIFIED"


@pytest.mark.parametrize("number", [__import__("errno").EDQUOT, __import__("errno").ENOSPC])
@pytest.mark.parametrize("stage", ["scratch_create", "archive_create", "archive_pack", "archive_extract"])
def test_storage_failure_preserves_errno_and_stage(tmp_path, monkeypatch, number, stage):
    monkeypatch.syspath_prepend(str(TOOLS))
    import changed_contracts as module
    import errno
    def fail(*args, **kwargs):
        raise OSError(number, __import__("os").strerror(number))
    original = module.subprocess.run
    if stage == "scratch_create":
        monkeypatch.setattr(module.tempfile, "TemporaryDirectory", fail)
    elif stage == "archive_create":
        monkeypatch.setattr(module.tempfile, "TemporaryFile", fail)
    else:
        def run(argv, *args, **kwargs):
            if (stage == "archive_pack" and argv[0] == "git") or (stage == "archive_extract" and argv[0] == "tar"):
                return fail()
            if argv[0] == "git":
                return subprocess.CompletedProcess(argv, 0, b"", b"")
            return original(argv, *args, **kwargs)
        monkeypatch.setattr(module.subprocess, "run", run)
    report = module.evaluate(tmp_path, "HEAD", [])
    assert report["status"] == "NOT VERIFIED"
    assert report["failureKind"] == "INFRASTRUCTURE"
    assert report["stage"] == stage
    assert report["errno"] == errno.errorcode[number]
    assert __import__("os").strerror(number) in report["reason"]


@pytest.mark.parametrize("leg", ["baseline", "candidate"])
def test_missing_benchmark_leg_is_preparation_failure(tmp_path, leg):
    import sys
    for name in ("input", "expected"):
        (tmp_path / name).write_text("good\n")
    candidate = tmp_path / "candidate"
    candidate.mkdir()
    present = candidate if leg == "baseline" else tmp_path
    (present / "bench.py").write_text("print('good')\n")
    result = subprocess.run([sys.executable, TOOLS / "dl-perf", "--baseline", "python3 bench.py",
        "--candidate", "python3 bench.py", "--input", "input", "--expected", "expected",
        "--build", "metadata only", "--tolerance", ".05", "--candidate-dir", str(candidate),
        "--isolated", "--file-lists", '[["bench.py"],["bench.py"]]'],
        cwd=tmp_path, capture_output=True, text=True)
    report = json.loads(result.stdout)
    assert result.returncode == 2 and report["status"] == "NOT VERIFIED", report
    assert report["failureKind"] == "BENCHMARK_INPUT" and report["leg"] == leg, report
    assert report["stage"] == "prepare" and report["wall_ns"] == [], report
    assert "bench.py" in report["reason"]


def test_archived_baseline_failure_preserves_leg_and_no_samples(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(TOOLS))
    from changed_contracts import evaluate_contracts
    archived = tmp_path / "archive"
    root = tmp_path / "repo"
    contract = archived / ".performance" / "fixture" / "contract.json"
    contract.parent.mkdir(parents=True)
    root.mkdir()
    contract.write_text(json.dumps({"benchmark":{"candidate_files":["catalog_bench"]},"workload":"input"}))
    def fail(*args, **kwargs):
        return subprocess.CompletedProcess(args, 2, json.dumps({"status":"NOT VERIFIED",
            "failureKind":"BENCHMARK_INPUT","stage":"prepare","leg":"baseline",
            "reason":"expected regular relative input file: catalog_bench","wall_ns":[]}), "")
    monkeypatch.setattr(subprocess, "run", fail)
    result = evaluate_contracts(root, "revision", [(".performance/fixture/contract.json",root)], archived)
    assert result["failureKind"] == "BENCHMARK_INPUT" and result["leg"] == "baseline"
    assert result["wall_ns"] == [] and result["status"] == "NOT VERIFIED"
    assert "approved git archive" in result["reason"] and "metadata" in result["reason"]
