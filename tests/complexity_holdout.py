"""Independent fixed holdout: report witness accuracy and detector resource growth.

Expected labels are per fixture, not a population-wide accuracy claim.
The detector never executes fixture code. Timings are observational.
"""
from collections import defaultdict
import json
from pathlib import Path
import resource
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
import tracemalloc

SCRIPTS = Path(__file__).resolve().parents[1] / "plugins/deadlion/skills/performance/scripts"
sys.path.insert(0, str(SCRIPTS))
from complexity import findings
from complexity_graph import single_findings
from recurrence import add_witnesses
# Keep the trusted scripts path for lazy analyzer imports during the in-process benchmark.

# Curated examples use fresh names and independent positive/negative labels.
CASES = [
    (".py", True, "def paths(k):\n if k<2: return 1\n return paths(k-1)+paths(k//3)\n"),
    (".py", False, "def tree(k):\n if k<2: return 1\n return tree(k//3)+tree(k//3)\n"),
    (".py", True, "def masks(k):\n return [False]*(3**k)\n"),
    (".py", False, "def masks(k):\n return range(3**k)\n"),
    (".py", True, "def work(k):\n return hop(k-1)+hop(k-2)\ndef hop(t):\n return work(t)\n"),
    (".py", False, "from functools import cache\n@cache\ndef work(k):\n if k<=2: return k\n return work(k-1)+work(k-3)\n"),
    (".py", True, "from functools import lru_cache\n@lru_cache(maxsize=1)\ndef work(k):\n if k<=2: return k\n return work(k-1)+work(k-3)\n"),
    (".py", False, "def work(k):\n if k>2: return work(k-1)\n return work(k-2)\n"),
    (".rs", True, "fn count(depth:usize, end:usize)->usize { if depth>=end {1} else {count(depth+1,end)+count(depth+1,end)} }"),
    (".rs", False, "fn count(n:usize)->usize { if n<2 {1} else {count(n/2)+count(n/2)} }"),
    (".rs", True, "fn visit(k:usize)->usize { if k==0 {return 1;} for j in 0..k {visit(k-1);} 1 }"),
    (".rs", False, "fn visit(k:usize)->usize { if k==0 {return 1;} for j in 0..1 {visit(k-1);} 1 }"),
    (".js", True, "function masks(depth) { for (let j=0;j<2**depth;j++) { visit(j); } }"),
    (".js", False, "function masks(depth) { for (let j=0;j<depth**2;j++) { visit(j); } }"),
    (".ts", True, "function masks(depth:number) { for (let j=0;j<2**depth;j++) { visit(j); } }"),
    (".ts", False, "function tree(k:number):number {return tree(k/2)+tree(k/2);}"),
    (".go", True, "func tree(k int) int {if k<2 {return k};return tree(k-1)+tree(k-3)}"),
    (".go", False, "func tree(k int) int {return tree(k/2)+tree(k/2)}"),
    (".java", True, "class Search { int walk(int k) {return walk(k-1)+walk(k-3);} }"),
    (".java", False, "class Search { int walk(int k) {return walk(k/2)+walk(k/2);} }"),
    (".kt", True, "fun masks(depth: Int) { for (j in 0 until (1 shl depth)) { consume(j) } }"),
    (".kt", False, "fun masks(depth: Int) { for (j in 0 until depth) { consume(j) } }"),
    (".c", True, "int tree(int k) { return tree(k-1)+tree(k-3); }"),
    (".c", False, "int tree(int k) { return tree(k/2)+tree(k/2); }"),
    (".cpp", True, "int tree(int k) { return tree(k-1)+tree(k-3); }"),
    (".cpp", False, "int tree(int k) { return tree(k/2)+tree(k/2); }"),
    (".cpp", True, "void scan(std::vector<int>& items) { while (std::next_permutation(items.begin(),items.end())) { consume(items); } }"),
    (".cpp", False, "void scan(std::vector<int>& items) { std::next_permutation(items.begin(),items.end()); }"),
    (".rs", True, "fn scan(xs: Vec<i32>, n: usize) { for p in xs.iter().permutations(n) { consume(p); } }"),
    (".rs", False, "fn scan(xs: Vec<i32>, n: usize) { let p = xs.iter().permutations(n); consume(p); }"),
    (".js", True, "function states(n) { return Array.from({length:2**n}); }"),
    (".js", False, "function states(n) { return Array.from({length:n**2}); }"),
    (".ts", True, "function states(n:number) { return Array.from({length:2**n}); }"),
    (".ts", False, "function states(n:number) { return Array.from({length:n**2}); }"),
    (".go", True, "func states(n uint) []byte { return make([]byte, 1<<n) }"),
    (".go", False, "func states(n uint) []byte { return make([]byte, n) }"),
]


def holdout(root):
    totals = defaultdict(lambda: dict(tp=0, tn=0, fp=0, fn=0))
    cases = []
    for i, (suffix, expected, code) in enumerate(CASES):
        path = root / ("case"+str(i)+suffix)
        path.write_text(code)
        started = time.perf_counter_ns()
        run = subprocess.run([sys.executable,SCRIPTS/"dl-analyze","--available","--json",path],
                             cwd=root,text=True,capture_output=True,timeout=30)
        if run.returncode:
            raise RuntimeError(run.stdout+run.stderr)
        result = json.loads(run.stdout)
        if suffix != ".py" and "ast-grep" not in result["checked_tools"]:
            raise RuntimeError("holdout requires ast-grep for non-Python fixtures")
        hits = [d["rule"] for d in result["diagnostics"] if d.get("growth",{}).get("reviewRequired")]
        actual = bool(hits)
        kind = ("tp" if expected else "fp") if actual else ("fn" if expected else "tn")
        totals[suffix][kind] += 1
        cases.append(dict(case=i,language=suffix,expected=expected,actual=actual,rules=hits,
                          elapsed_ns=time.perf_counter_ns()-started))
    return dict(byLanguage=dict(totals),cases=cases,peakChildRssKiB=resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss)


def detector_scaling():
    output = []
    for n in (16,64,256):
        code = "\n".join(f"def f{i}(k):\n if k<2: return k\n return f{i}(k-1)+f{i}(k-2)\n" for i in range(n))
        times, peaks = [], []
        for _ in range(3):
            tracemalloc.start()
            start = time.perf_counter_ns()
            risks = list(findings("generated.py",code))
            risks.extend(single_findings("generated.py",code))
            models = add_witnesses("generated.py",code,risks)
            times.append(time.perf_counter_ns()-start)
            peaks.append(tracemalloc.get_traced_memory()[1])
            tracemalloc.stop()
            assert len(models)==n and len(risks)==n
        output.append(dict(functions=n,sourceBytes=len(code.encode()),medianElapsedNs=int(statistics.median(times)),
                           peakTracedBytes=max(peaks)))
    return output


if __name__ == "__main__":
    if not shutil.which("ast-grep"):
        raise SystemExit("ast-grep required")
    with tempfile.TemporaryDirectory(prefix="dl-complexity-holdout-") as directory:
        result=holdout(Path(directory))
    result["detectorScaling"]=detector_scaling()
    print(json.dumps(result,indent=2))
    if any(v["fp"] or v["fn"] for v in result["byLanguage"].values()):
        raise SystemExit(1)
