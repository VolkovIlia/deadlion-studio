"""Static witnesses and integration through all Python analyzer entrypoints."""
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import textwrap

import pytest

SCRIPTS = Path(__file__).resolve().parents[1] / "plugins/deadlion/skills/performance/scripts"
spec = importlib.util.spec_from_file_location("complexity", SCRIPTS / "complexity.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def scan(code):
    return list(module.findings("sample.py", textwrap.dedent(code)))


@pytest.mark.parametrize("source", [
    "def f(n):\n if n < 2: return n\n return f(n-1) + f(n-2)",
    "def f(n):\n if n < 2: return n\n a = f(n-1)\n b = f(n-2)\n return a+b",
    "def f(n):\n if n < 2: return n\n if n % 2: f(n-1)\n return f(n-2)",
    "def f(n):\n return f(n=n-1) + f(n=n-2)",
    "def f(xs):\n for x in xs: f(xs[1:])",
    "def f(i):\n return f(i+1) + f(i+1)",
    "class C:\n def f(self,n):\n  return self.f(n-1) + self.f(n-2)",
    "from functools import cache\n@cache\ndef f(n):\n return f(n-1) + f(n-2)",
    "def f(n,m):\n return f(n-1,m) + f(n,m-1)",
])
def test_recursive_risks(source):
    rows = scan(source)
    assert rows and all(r["growth"]["reviewRequired"] for r in rows)
    assert all(r["confidence"] == "heuristic" for r in rows)
    assert any(r["rule"] == module.RULE_RECURSION for r in rows)


def test_coupled_dimensions():
    [row] = scan("def f(n,m):\n return f(n-1,m) + f(n,m-1)")
    assert row["growth"]["coupledDimensions"] == ["m", "n"]


@pytest.mark.parametrize("source", [
    "def f(n):\n return f(n//2) + f(n//2) if n > 1 else n",
    "def f(n):\n if n > 2: return f(n-1)\n return f(n-2)",
    "def f(n):\n if n > 2: f(n-1)\n else: f(n-2)",
    "def f(n):\n return f(n-1) if n > 2 else f(n-2)",
    "def f(n):\n for _ in range(1): f(n-1)",
    "def f(n):\n def g(): return f(n-1)\n return f(n-2)",
    "def f(n):\n return 2**n",
    "def f(n):\n return range(2**n)",
    "def f():\n n = 8\n return list(range(2**n))",
    "def f(n):\n for i in range(0,2**n,2**n): pass",
    "from itertools import combinations\ndef f(xs):\n return list(combinations(xs, 2))",
    "from itertools import product\ndef f(n):\n return product(range(2),repeat=n)",
    "from itertools import product\ndef f(n):\n return list(product([1],repeat=n))",
])
def test_not_obvious_exponential(source):
    assert scan(source) == []


@pytest.mark.parametrize("source", [
    "def f(n):\n for i in range(1<<n): print(i)",
    "def f(n):\n return sum(range(2**n))",
    "def f(n):\n work = range(pow(2,n))\n return list(work)",
    "def f(n):\n return [x for x in range(3**n)]",
    "from itertools import product as cart\ndef f(n):\n return list(cart(range(2),repeat=n))",
    "import itertools as it\ndef f(xs):\n yield from it.permutations(xs)",
    "import itertools\ndef f(n):\n return list(itertools.permutations(range(n)))",
    "from itertools import combinations\ndef f(xs,k):\n return list(combinations(xs,k))",
    "from itertools import product\ndef f(n):\n return list(product(*[range(2)]*n))",
])
def test_enumeration(source):
    rows = scan(source)
    assert any(r["rule"] == module.RULE_ENUMERATION and r["growth"]["reviewRequired"] for r in rows)


def test_analyzer_fallback_is_not_a_bypass(tmp_path):
    p = tmp_path / "candidate.py"
    p.write_text("def f(n):\n return f(n-1) + f(n-2)\n")
    for args in ([], ["--deep"]):
        result = subprocess.run([sys.executable, SCRIPTS / "dl-analyze", "--available", "--json", *args, p],
                                env={**os.environ, "PATH": str(tmp_path)}, capture_output=True, text=True, check=True)
        report = json.loads(result.stdout)
        assert any(row["rule"] == module.RULE_RECURSION and row["growth"]["reviewRequired"]
                   for row in report["diagnostics"])


@pytest.mark.skipif(not shutil.which("ruff"), reason="ruff unavailable")
def test_fast_deep_and_cache_entrypoints(tmp_path):
    p = tmp_path / "candidate.py"
    code = "def f(n):\n return f(n-1) + f(n-2)\n"
    p.write_text(code)
    for args in (["--stdin-name", str(p)], ["--json", str(p)],
                 ["--json", "--deep", "--available", str(p)],
                 ["--json", "--cache-dir", str(tmp_path/"cache"), str(p)]):
        result = subprocess.run([sys.executable, SCRIPTS / "dl-analyze", *args], input=code,
                                capture_output=True, text=True, check=True)
        assert any(row["rule"] == module.RULE_RECURSION and row["growth"]["reviewRequired"]
                   for row in json.loads(result.stdout)["diagnostics"])


@pytest.mark.skipif(not shutil.which("ast-grep"), reason="ast-grep unavailable")
@pytest.mark.parametrize("code,rule", [
    ("fn f(n: usize) -> usize { if n < 2 { n } else { f(n - 1) + f(n - 2) } }",
     "dl-rust-additive-branching"),
    ("fn f(n: usize) { for i in 0..(1usize << n) { consume(i); } }",
     "dl-rust-exponential-range"),
    ("fn f(n: u32) { for i in 0..2usize.pow(n) { consume(i); } }",
     "dl-rust-exponential-pow-range"),
])
def test_rust_structural_findings_enter_gate_format(tmp_path, code, rule):
    p = tmp_path / "candidate.rs"
    p.write_text(code)
    result = subprocess.run([sys.executable, SCRIPTS / "dl-analyze", "--json", str(p)],
                            capture_output=True, text=True, check=True)
    rows = json.loads(result.stdout)["diagnostics"]
    assert any(row["rule"] == rule and row["growth"]["dimension"] == "n"
               and row["growth"]["reviewRequired"] for row in rows), rows
