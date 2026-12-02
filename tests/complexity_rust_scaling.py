"""One Rust detector size per process; compare two checkouts, never execute fixtures."""
import argparse
import json
from pathlib import Path
import resource
import runpy
import statistics
import sys
import tempfile
import time
import tracemalloc


def measure(checkout, count):
    scripts = checkout.resolve() / 'plugins/deadlion/skills/performance/scripts'
    sys.path.insert(0, str(scripts))
    structural = runpy.run_path(str(scripts / 'dl-analyze'))['structural']
    source = '\n'.join(f'fn f{i}(n:u32)->u32 {{ if n<2 {{return 1;}} let a=f{i}(n-1); let b=f{i}(n-2); a+b }}'
                       for i in range(count))
    times, peaks = [], []
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / 'generated.rs'
        path.write_text(source, encoding='utf-8')
        for _ in range(3):
            tracemalloc.start()
            start = time.perf_counter_ns()
            rows = list(structural([path]))
            times.append(time.perf_counter_ns() - start)
            peaks.append(tracemalloc.get_traced_memory()[1])
            tracemalloc.stop()
            assert {r['symbol'] for r in rows if r.get('growth', {}).get('reviewRequired')} == {
                f'f{i}' for i in range(count)}
    return dict(functions=count, sourceBytes=len(source.encode()), medianElapsedNs=int(statistics.median(times)),
                peakPythonTracedBytes=max(peaks), peakChildRssKiB=resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('checkout', type=Path)
    parser.add_argument('functions', type=int, choices=(16, 64, 256))
    args = parser.parse_args()
    print(json.dumps(measure(args.checkout, args.functions)))
