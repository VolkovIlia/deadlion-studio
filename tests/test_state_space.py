"""Independent state-space and storage witnesses through the production scanner."""
import ast
import json
import os
from pathlib import Path
import subprocess
import sys
import textwrap

import pytest

SCRIPTS = Path(__file__).resolve().parents[1] / "plugins/deadlion/skills/performance/scripts"
sys.path.insert(0, str(SCRIPTS))
from complexity import findings
from recurrence import add_witnesses
from memo_bounds import proof_rows
import space_bounds  # load the trusted lazy dependency before restoring sys.path
sys.path.remove(str(SCRIPTS))


def analyze(code):
    code = textwrap.dedent(code)
    rows = list(findings("sample.py", code))
    models = add_witnesses("sample.py", code, rows)
    return rows, models


@pytest.mark.parametrize("import_stmt,decorator", [
    ("from functools import cache", "@cache"),
    ("import functools as ft", "@ft.cache"),
    ("from functools import lru_cache as memo", "@memo(maxsize=None)"),
])
def test_one_dimensional_proof(import_stmt, decorator):
    code = f"{import_stmt}\n{decorator}\ndef f(n):\n if n < 2: return n\n return f(n-1)+f(n-2)\n"
    risks, models = analyze(code)
    [proof] = models
    assert proof["status"] == "SOLVED_MODEL"
    assert proof["stateUpperBound"] == "(n+1)" and proof["stackFrameUpperBound"] == "1 + n"
    assert proof["order"] == "O(n) scalar work"
    assert proof["spaceOrder"] == "O(n + n) cache entries and stack frames"
    assert risks and all(not row["growth"]["reviewRequired"] for row in risks)
    assert risks[0]["growth"]["memoization"]["keyTransitions"] == [[1],[2]]


def test_two_axis_cardinality():
    rows, models = analyze("from functools import cache\n@cache\ndef f(n,m):\n if n<1 or m<1: return 1\n return f(n-1,m)+f(n,m-1)\n")
    [proof] = models
    assert proof["stateUpperBound"] == "(n+1)*(m+1)"
    assert proof["stackFrameUpperBound"] == "1 + n + m"
    assert all(not row["growth"]["reviewRequired"] for row in rows)


@pytest.mark.parametrize("code", [
    "@cache\ndef f(n):\n if n<2: return n\n return f(n-1)+f(n-2)",
    "from functools import lru_cache\n@lru_cache(maxsize=1)\ndef f(n):\n if n<2: return n\n return f(n-1)+f(n-2)",
    "from functools import cache\ncache = lambda fn: fn\n@cache\ndef f(n):\n if n<2: return n\n return f(n-1)+f(n-2)",
    "from functools import cache\n@cache\ndef f(n):\n if n<2: return n\n return f(n-1)*f(n-2)",
    "from functools import cache\n@cache\ndef f(n):\n if n<2: return n\n return f(n-1)+f(n+1)",
    "from functools import cache\n@cache\ndef f(n):\n if n<1: return n\n return f(n-2)+f(n-2)",
    "from functools import cache\n@cache\ndef f(n,m):\n if n<1: return 1\n return f(n-1,m)+f(n-1,m+1)",
    "from functools import cache\n@cache\ndef f(n):\n if n<2: return n\n return f(n-1)+f(n-2)+external(n)",
    "from functools import cache\n@cache\ndef f(n):\n if n<2: return n\n return f(n-1)+f(n-2)\nf.cache_clear()",
])
def test_annotation_is_not_a_proof(code):
    rows, models = analyze(code)
    assert not list(proof_rows(ast.parse(code), "sample.py"))
    assert any(r["growth"]["reviewRequired"] for r in rows), rows
    assert not any(m.get("cacheKind") for m in models)


@pytest.mark.parametrize("code", [
    "def allocate(n):\n return [None]*(1<<n)",
    "def allocate(n):\n return bytearray(2**n)",
    "def allocate(n):\n return list(range(2**n))",
    "def allocate(n):\n return [i for i in range(2**n)]",
    "def allocate(n):\n a=[0]\n for _ in range(n): a += a\n return a",
    "def allocate(n):\n a=[0]\n for _ in range(n): a = a * 2\n return a",
    "from itertools import permutations\ndef allocate(xs):\n return tuple(permutations(xs))",
])
def test_storage_risks(code):
    rows, _ = analyze(code)
    assert any(r["growth"].get("resource") == "memory" and r["growth"]["reviewRequired"] for r in rows), rows


@pytest.mark.parametrize("code", [
    "def f(n):\n return 2**n",
    "def f(n):\n return range(2**n)",
    "def f(n):\n return [None]*n",
    "def f(n):\n return [i for i in range(2**n) if i<2]",
    "def f(n):\n a=[]\n for _ in range(n): a += a\n return a",
    "def f(n):\n a=1\n for _ in range(n): a *= 2\n return a",
    "from itertools import permutations\ndef f(xs):\n return permutations(xs)",
])
def test_not_proven_storage_risk(code):
    rows, _ = analyze(code)
    assert not any(r["growth"].get("resource") == "memory" for r in rows), rows


@pytest.mark.parametrize("body,expected", [
    ("return f(n-1)+1", "O(n) stack frames"),
    ("return f(n//2)+f(n//2)", "O(log n) stack frames"),
    ("return f(n-1)+f(n-2)", "O(n) stack frames"),
])
def test_recursive_frames_are_not_recursive_work(body, expected):
    _, [model] = analyze("def f(n):\n if n<2: return 1\n "+body)
    assert model["spaceOrder"] == expected
    assert "byte-size" in model["spaceBasis"]


def test_fallback_cli_keeps_both_models_and_storage_risks(tmp_path):
    path = tmp_path / "candidate.py"
    path.write_text("from functools import cache\n@cache\ndef f(n):\n if n<2: return n\n return f(n-1)+f(n-2)\ndef allocate(n):\n return [0]*(2**n)\n")
    run = subprocess.run([sys.executable,SCRIPTS/"dl-analyze","--available","--json",path],
        cwd=tmp_path, env={**os.environ,"PATH":str(tmp_path)}, text=True,capture_output=True,check=True)
    data = json.loads(run.stdout)
    assert any(m.get("cacheKind") for m in data["complexity_models"])
    assert any(d["growth"].get("resource")=="memory" and d["growth"]["reviewRequired"] for d in data["diagnostics"])
    assert not any(d["growth"].get("memoization") and d["growth"]["reviewRequired"] for d in data["diagnostics"])


def test_visible_stdlib_shadow_does_not_clear_risk(tmp_path):
    path = tmp_path / "candidate.py"
    source = "from functools import cache\n@cache\ndef f(n):\n if n<2: return n\n return f(n-1)+f(n-2)"
    path.write_text(source)
    (tmp_path/"functools.py").write_text("def cache(fn): return fn\n")
    rows = list(findings(path,source))
    models = add_witnesses(path,source,rows)
    assert any(r["growth"]["reviewRequired"] for r in rows)
    assert not any(m.get("cacheKind") for m in models)
