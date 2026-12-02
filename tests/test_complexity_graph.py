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
    assert project_findings(tmp_path, [a])[1] is True
    with pytest.raises(ValueError, match="resource limits"):
        project_findings(tmp_path, [a,b])
