"""Verify language-specific AST witnesses reach the mandatory gate metadata."""
import json
from pathlib import Path
import shutil
import subprocess
import sys

import pytest
from native_growth_cases import LANGS, OPS, observe
from rust_growth_cases import test_rust_recursion_boundary

SCRIPTS = Path(__file__).resolve().parents[1] / "plugins/deadlion/skills/performance/scripts"

@pytest.mark.skipif(not shutil.which("ast-grep"), reason="ast-grep unavailable")
@pytest.mark.parametrize("suffix,code,rule", [
    (".js", "function f(n) { return n<2 ? n : f(n-1)+f(n-2); }", "dl-js-additive-branching"),
    (".ts", "function f(n: number): number { return n<2 ? n : f(n-1)+f(n-2); }", "dl-ts-additive-branching"),
    (".go", "func f(n int) int { if n<2 { return n }; return f(n-1)+f(n-2) }", "dl-go-additive-branching"),
    (".java", "class A { int f(int n) { return n<2 ? n : f(n-1)+f(n-2); } }", "dl-java-additive-branching"),
    (".c", "int f(int n) { return n<2 ? n : f(n-1)+f(n-2); }", "dl-c-additive-branching"),
    (".cpp", "int f(int n) { return n<2 ? n : f(n-1)+f(n-2); }", "dl-cpp-additive-branching"),
    (".kt", "fun f(n: Int): Int { return if (n<2) n else f(n-1)+f(n-2) }", "dl-kotlin-additive-branching"),
    (".js", "function f(n) { for (let i=0;i<(1<<n);i++) { use(i); } }", "dl-js-exponential-loop"),
    (".ts", "function f(n:number) { for (let i=0;i<(1<<n);i++) { use(i); } }", "dl-ts-exponential-loop"),
    (".c", "void f(int n) { for (int i=0;i<(1<<n);i++) { use(i); } }", "dl-c-exponential-loop"),
    (".cpp", "void f(int n) { for (int i=0;i<(1<<n);i++) { use(i); } }", "dl-cpp-exponential-loop"),
    (".java", "class A { void f(int n) { for (int i=0;i<(1<<n);i++) { use(i); } } }", "dl-java-exponential-loop"),
    (".go", "func f(n uint) { for i:=0;i<(1<<n);i++ { use(i) } }", "dl-go-exponential-loop"),
    (".rs", "fn f(n: usize) -> usize { let a = f(n - 1); let b = f(n - 2); a + b }", "dl-rust-separated-branching"),
])
def test_growth_witness_metadata(tmp_path, suffix, code, rule):
    path = tmp_path / ("candidate" + suffix)
    path.write_text(code)
    run = subprocess.run([sys.executable, SCRIPTS / "dl-analyze", "--json", str(path)],
                         cwd=tmp_path, check=True, capture_output=True, text=True)
    rows = json.loads(run.stdout)["diagnostics"]
    assert any(r["rule"] == rule and r["growth"]["dimension"] == "n" and
               r["growth"]["reviewRequired"] and r["category"] == "algorithmic" for r in rows), rows


@pytest.fixture(scope="module")
def native_growth(tmp_path_factory):
    assert shutil.which("ast-grep"), "native growth acceptance requires ast-grep"
    return observe(SCRIPTS, tmp_path_factory.mktemp("native_growth"))


@pytest.mark.parametrize("lang", LANGS)
@pytest.mark.parametrize("family", OPS)
def test_native_growth_cell(native_growth, lang, family):
    errors = []
    cases = [(variant, positive, rows) for language, group, variant, positive, rows in native_growth
             if (language, group) == (lang, family)]
    assert {positive for _, positive, _ in cases} == {True, False}
    for variant, positive, rows in cases:
        matched = any(row["operation"] == OPS[family] and row["dimension"] == "width" and
                      (family != "allocation" or row.get("resource") == "memory") for row in rows)
        if (positive and not matched) or (not positive and rows):
            errors.append(("FN" if positive else "FP", variant, rows))
    assert not errors, errors
