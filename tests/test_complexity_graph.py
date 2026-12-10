"""Independent positive and negative interprocedural growth witnesses."""
import json
from pathlib import Path
import subprocess
import sys
import textwrap

import pytest

SCRIPTS = Path(__file__).resolve().parents[1] / "plugins/deadlion/skills/performance/scripts"
sys.path.insert(0, str(SCRIPTS))
from complexity_graph import single_findings, project_findings, RULE
sys.path.remove(str(SCRIPTS))


@pytest.mark.parametrize("source", [
    """def f(n):
        return g(n-1)+g(n-2) if n > 1 else n
    def g(k):
        return f(k)""",
    """def f(n):
        return g(n)
    def g(k):
        return f(k-1)+f(k-2) if k > 1 else k""",
    """def f(n):
        return g(n-1)+g(n//2) if n > 1 else n
    def g(k):
        return f(k)""",
    """def f(n):
        a = f
        return a(n-1)+a(n-2) if n > 1 else n""",
    """class Solver:
        def f(self,n):
            return self.g(n-1)+self.g(n-2)
        def g(self,k):
            return self.f(k)""",
    """def f(n):
        return left(n-1)+right(n-2)
    def left(k):
        return f(k)
    def right(k):
        return f(k)""",
])
def test_branching_cycles(source):
    rows = single_findings("candidate.py", textwrap.dedent("    " + source))
    assert rows and all(r["rule"] == RULE and r["growth"]["reviewRequired"] for r in rows), rows
    assert all(len(r["witness"]) == 2 and r["callCycle"] for r in rows)


@pytest.mark.parametrize("source", [
    """def f(n):
        return g(n//2)+g(n//2)
    def g(k):
        return f(k)""",
    """def f(n):
        if n % 2:
            return g(n-1)
        return g(n-2)
    def g(k):
        return f(k)""",
    """def f(n):
        return g(n-1)
    def g(k):
        return f(k)""",
    """def f(n):
        return g(n-1)+g(n-2)
    def g(k):
        return k""",
    """def f(n,g):
        return g(n-1)+g(n-2)
    def g(k):
        return f(k, None)""",
])
def test_nonbranching_or_unresolved(source):
    assert not single_findings("candidate.py", textwrap.dedent("    " + source))


def test_changed_helper_and_unchanged_caller(tmp_path):
    a, b = tmp_path / "entry.py", tmp_path / "helper.py"
    a.write_text("from helper import hop as g\ndef f(n):\n return g(n-1)+g(n-2) if n>1 else n\n")
    b.write_text("import entry as e\ndef hop(k):\n return e.f(k)\n")
    subprocess.run(["git", "init", "-q", str(tmp_path)], check=True)
    subprocess.run(["git", "-C", str(tmp_path), "add", "entry.py", "helper.py"], check=True)
    rows, partial = project_findings(tmp_path, [b])
    assert not partial
    assert len(rows) == 1 and rows[0]["file"] == str(a)
    assert set(rows[0]["related_files"]) == {str(a), str(b)}
    out = subprocess.run([sys.executable, SCRIPTS / "dl-analyze", "--available", "--json", str(b)],
                         cwd=tmp_path, check=True, capture_output=True, text=True)
    assert any(r["rule"] == RULE for r in json.loads(out.stdout)["diagnostics"])
    b.write_text("def hop(k):\n return k\n")
    assert project_findings(tmp_path, [b])[0] == []


def test_context_truncation_is_reported(tmp_path, monkeypatch):
    import complexity_graph as module
    subprocess.run(["git", "init", "-q", str(tmp_path)], check=True)
    a, b = tmp_path / "a.py", tmp_path / "b.py"
    a.write_text("def f(n): return n\n")
    b.write_text("def g(n): return n\n")
    monkeypatch.setattr(module, "MAX_FILES", 1)
    _, partial, coverage = module.project_report(tmp_path, [a])
    assert partial and "context file-count limit" in coverage["incompleteReasons"]
    with pytest.raises(ValueError, match="resource limits"):
        project_findings(tmp_path, [a,b])


def test_wide_explicit_scope_includes_cross_file_witness(tmp_path):
    subprocess.run(["git", "init", "-q", str(tmp_path)], check=True)
    inputs = [tmp_path / f"module_{index:03}.py" for index in range(165)]
    for path in inputs:
        path.write_text("def f(n): return n\n")
    entry, helper = inputs[-2:]
    entry.write_text(f"from {helper.stem} import hop\ndef f(n): return hop(n-1)+hop(n-2) if n>1 else n\n")
    helper.write_text(f"from {entry.stem} import f\ndef hop(n): return f(n)\n")

    rows, partial = project_findings(tmp_path, inputs)

    assert not partial
    assert {row["file"] for row in rows} == {str(entry)}
    assert set(rows[0]["related_files"]) == {str(entry), str(helper)}


# Independently labeled project cases; the original holdout stays frozen.
PROJECT_CASES = [
    ("attribute-alias", "again = remote.forward\n return again(depth-1)+again(depth-2)",
     "return project.route(level)", True),
    ("acyclic-alias", "again = remote.forward\n return again(depth-1)+again(depth-2)",
     "return level", False),
    ("mixed-mutual", "return remote.forward(depth-1)+remote.forward(depth//2)",
     "return project.route(level)", True),
    ("halves-with-offset", "return remote.forward(depth//2)+remote.forward(depth//2)",
     "return project.route(level-1)", False),
    ("exclusive-helper", "if depth%2: return remote.forward(depth-1)\n return remote.forward(depth-2)",
     "return project.route(level)", False),
    ("exclusive-offset", "if depth%2: return remote.forward(depth//2)+remote.forward(depth//2)\n return remote.forward(depth-1)",
     "return project.route(level)", False),
]


@pytest.mark.parametrize("case,body,bridge,expected", PROJECT_CASES, ids=[r[0] for r in PROJECT_CASES])
def test_project_growth_boundary(tmp_path, case, body, bridge, expected):
    entry, helper = tmp_path / "entry.py", tmp_path / "bridge.py"
    entry.write_text("import bridge as remote\ndef route(depth):\n if depth<3: return 1\n " + body + "\n")
    helper.write_text("import entry as project\ndef forward(level):\n " + bridge + "\n")
    subprocess.run(["git", "init", "-q", str(tmp_path)], check=True)
    rows, partial = project_findings(tmp_path, [helper])
    assert not partial
    assert bool(rows) == expected, (case, rows)
    if expected:
        assert any(r["growth"]["dimension"] == "depth" and str(helper) in r["related_files"] for r in rows)


@pytest.mark.parametrize("cache,params,guard,branches,review", [
    ("cache", "left", "left<3", "visit(left-1)+visit(left-3)", False),
    ("lru_cache(maxsize=2)", "left", "left<3", "visit(left-1)+visit(left-3)", True),
    ("cache", "left,key", "left<1", "visit(left-1,key*2)+visit(left-1,key*2+1)", True),
])
def test_cache_state_boundary(tmp_path, cache, params, guard, branches, review):
    path = tmp_path / "cachecase.py"
    path.write_text(f"import functools\n@functools.{cache}\ndef visit({params}):\n if {guard}: return 1\n return {branches}\n")
    run = subprocess.run([sys.executable, SCRIPTS / "dl-analyze", "--available", "--json", path],
                         cwd=tmp_path, check=True, capture_output=True, text=True)
    data = json.loads(run.stdout)
    assert any(r.get("growth", {}).get("reviewRequired") and r["growth"]["operation"] == "branching-recursion"
               for r in data["diagnostics"]) == review
    if not review:
        assert any(m.get("stateUpperBound") for m in data["complexity_models"])


def test_partial_resolution_names_missing_evidence(tmp_path):
    import complexity_graph as module
    path = tmp_path / "switch.py"
    path.write_text("def relay(x): return x\ndef visit(n, cb, args):\n return relay(n*n)+cb(n)+relay(*args)\n")
    subprocess.run(["git", "init", "-q", str(tmp_path)], check=True)
    rows, partial_context, coverage = module.project_report(tmp_path, [path])
    assert not rows and not partial_context
    assert (coverage["unresolvedCalls"], coverage["unsupportedArgumentMaps"],
            coverage["unsupportedTransitions"]) == (1, 1, 1)
    assert "unmodeled argument transition" in coverage["incompleteReasons"]
