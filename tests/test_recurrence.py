"""Conditional work models: positive, negative and gate-integration fixtures."""
from collections import Counter
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import textwrap

import pytest

SCRIPTS = Path(__file__).resolve().parents[1] / "plugins/deadlion/skills/performance/scripts"
sys.path.insert(0, str(SCRIPTS))
from recurrence import models, solve, RULE
sys.path.remove(str(SCRIPTS))


def model(body, signature="f(n)", guard="if n < 2: return 1"):
    source = f"def {signature}:\n    {guard}\n" + textwrap.indent(textwrap.dedent(body), "    ")
    rows = list(models("candidate.py", source))
    assert len(rows) == 1, rows
    return rows[0]


@pytest.mark.parametrize("body,order,family,risk", [
    ("return f(n-1)+1", "Theta(n)", "polynomial", False),
    ("return f(n-3)+1", "Theta(n)", "polynomial", False),
    ("return f(n//2)+1", "Theta(log n)", "polynomial", False),
    ("return f(n//2)+f(n//2)", "Theta(n^log_2(2))", "polynomial", False),
    ("for i in range(n): pass\nreturn f(n-1)", "Theta(n^2)", "polynomial", False),
    ("for i in range(n): pass\nreturn f(n//2)+f(n//2)", "Theta(n log n)", "polynomial", False),
    ("for i in range(n):\n for j in range(n): pass\nreturn f(n//2)+f(n//2)", "Theta(n^2)", "polynomial", False),
    ("return f(n-1)+f(n-1)", "Theta((2^(1/1))^n)", "exponential", True),
    ("return f(n-1)+f(n-2)", "Theta(r^n), sum(a_k*r^(-k))=1, r>1", "exponential", True),
    ("for i in range(n): f(n-1)\nreturn 1", "Theta(n!)", "factorial", True),
    ("for i in range(n): f(n//2)\nreturn 1", "2^Theta((log n)^2)", "quasipolynomial", True),
    ("return f(n-1)+f(n//2)", "superpolynomial risk (exact order unsupported)", "mixed", True),
])
def test_extracted_models(body, order, family, risk):
    row = model(body)
    assert row["order"] == order and row["family"] == family and row["reviewRequired"] is risk, row
    assert row["status"] == ("UNSUPPORTED_ORDER" if family == "mixed" else "SOLVED_MODEL")
    assert row["assumptions"] and row["terms"] and row["recurrence"].startswith("T(n) = ")


@pytest.mark.parametrize("body", [
    "return f(n)",
    "return f(n+1)",
    "return f(n//1)",
    "return f(n-1)+external(n)",
    "if n%2: return f(n-1)\nreturn f(n-2)",
    "n = n-1\nreturn f(n-1)",
    "for i in range(n):\n if i: break\nreturn f(n-1)",
    "return f(n-1)**2",
    "return f(n-1, n)",
    "for range in range(n): pass\nreturn f(n-1)",
])
def test_unsupported_is_not_positive_evidence(body):
    row = model(body)
    assert row["status"] == "UNSUPPORTED" and row["reason"]
    assert "order" not in row and not row["reviewRequired"]


def test_decorated_recursion_is_not_solved():
    [row] = models("candidate.py", "@cache\ndef f(n):\n if n < 2: return n\n return f(n-1)+f(n-2)")
    assert row["status"] == "UNSUPPORTED" and "order" not in row


def test_rational_akra_bazzi_threshold():
    assert solve(Counter({("divide",2,0):1,("divide",3,0):1}),1)[1] == "Theta(n)"
    assert solve(Counter({("divide",2,0):1,("divide",3,0):1}),0)[1] == "Theta(n^p), sum(a_i/b_i^p)=1"
    assert solve(Counter({("divide",2,0):2}),1)[1] == "Theta(n log n)"


def run_analyzer(path, flags, source=None, env=None):
    run = subprocess.run([sys.executable, SCRIPTS / "dl-analyze", *flags],
                         cwd=path.parent, input=source, env=env, text=True, capture_output=True)
    assert run.returncode == 0, (run.stdout, run.stderr)
    return json.loads(run.stdout)


def test_mixed_recurrence_is_not_lost_without_ruff_or_git(tmp_path):
    path = tmp_path / "candidate.py"
    source = "def f(n):\n if n < 2: return 1\n return f(n-1)+f(n//2)\n"
    path.write_text(source)
    result = run_analyzer(path, ["--available", "--json", str(path)],
                          env={**os.environ, "PATH": str(tmp_path)})
    assert result["complexity_models"][0]["family"] == "mixed"
    assert any(d["rule"] == RULE and d["growth"]["reviewRequired"] for d in result["diagnostics"])


@pytest.mark.skipif(not shutil.which("ruff"), reason="ruff unavailable")
def test_models_survive_cache_and_stdin(tmp_path):
    path = tmp_path / "candidate.py"
    source = "def f(n):\n if n < 2: return 1\n return f(n//2)\n"
    path.write_text(source)
    flags = ["--json", "--cache-dir", str(tmp_path/"cache"), str(path)]
    for args, content in [(flags,None),(flags,None),(["--stdin-name", str(path)],source)]:
        result = run_analyzer(path, args, content)
        assert result["complexity_models"][0]["order"] == "Theta(log n)"
        assert not any(d.get("growth",{}).get("reviewRequired") for d in result["diagnostics"])
    path.write_text("def f(n):\n if n < 2: return 1\n return f(n-1)+f(n-2)\n")
    result = run_analyzer(path, flags)
    risks = [d for d in result["diagnostics"] if d.get("growth",{}).get("reviewRequired")]
    assert len(risks) == 1 and risks[0]["growth"]["symbolic"]["family"] == "exponential"
