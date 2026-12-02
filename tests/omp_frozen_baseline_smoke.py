"""Exercise Piano's two benchmark preparation outcomes through real OMP receipts."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
from http.server import HTTPServer

from omp_autonomy_fixture import installed, load, run
from omp_engineering_smoke import PLUGIN, Transport, fixture

ORIGINAL = 'n = int(input())\nkeys = list(range(n))\nprint(sum(i in keys for i in range(n)))\n'
CANDIDATE = ORIGINAL.replace('list(range(n))', 'set(range(n))')
BUDGET = {'max_wall_ratio': 2}
WORKLOAD = b'5000\n'
EXPECTED = b'5000\n'  # Every integer in range(5000) is present exactly once.
SANDBOX_PYTHON = '/usr/bin/python3'  # The isolated capsule exposes /usr, not the test runner's virtualenv.


def approve(source, good):
    area = source / '.performance/catalog'
    area.mkdir(parents=True)
    (source / 'candidate').write_text(ORIGINAL)
    (source / '.gitignore').write_text('catalog_bench\n')
    (area / 'original.py').write_text(ORIGINAL)
    (area / 'input').write_bytes(WORKLOAD)
    (area / 'expected').write_bytes(EXPECTED)
    baseline = 'original.py' if good else 'catalog_bench'
    contract = json.loads((PLUGIN / 'evals/indexed-membership/contract.json').read_bytes())
    contract.update(scale='n=q=5000', build=f'touch {source.parent}/BUILD_MUST_NOT_RUN', budget=BUDGET,
                    benchmark=dict(candidate_root='.', baseline=[SANDBOX_PYTHON, baseline],
                                   baseline_files=[baseline], candidate=[SANDBOX_PYTHON, 'catalog_bench'],
                                   candidate_files=['catalog_bench', 'candidate'], expected='expected'))
    (area / 'contract.json').write_text(json.dumps(contract))
    fixture.git(source, 'add', '.gitignore', 'candidate', '.performance')
    fixture.git(source, '-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.invalid',
                'commit', '-qm', 'approve frozen catalog benchmark and stdout oracle')
    assert not fixture.git(source, 'ls-files', '*catalog_bench')
    return fixture.git(source, 'rev-parse', 'HEAD')


def scenario(root, server, good):
    source, env, plugin = installed(root, server)
    policy = root / 'policy.json'
    policy.write_text(json.dumps(dict(maxCorrections=0, testsScope=['candidate'], tests=[sys.executable, '-c',
        "import subprocess,sys; assert subprocess.check_output([sys.executable,'candidate'],input=b'7\\n')==b'7\\n'"])))
    env.update(DL_ENGINEERING_POLICY=str(policy), TMPDIR=str(root))
    revision = approve(source, good)
    # Build exclusively from the exact bytes subsequently installed by OMP. The artifact
    # stays ignored: the archive must never inherit it from the candidate checkout.
    draft = root / 'next.py'
    draft.write_text(CANDIDATE)
    binary = source / 'catalog_bench'
    subprocess.run([SANDBOX_PYTHON, '-I', '-c',
                    "import py_compile,sys; py_compile.compile(sys.argv[1], sys.argv[2], 'candidate', doraise=True)",
                    draft, binary], check=True)
    verdict = run(plugin, source, env, server, {0: ('write', {'path': 'candidate', 'content': CANDIDATE})},
                  'Implement the requested edit.', seconds=90)
    assert verdict['state'] == ('VERIFIED' if good else 'INCOMPLETE'), verdict
    assert verdict.get('report', {}).get('receipt'), verdict
    report = load(verdict['report']['receipt'])
    assert report['receiptScope']['kind'] == 'CHANGED_SCOPE', report
    group, = [c for c in report['checks'] if c['name'] == 'approved contracts']
    data = group['data']
    assert data['approved_revision'] == revision and (source / 'candidate').read_text() == CANDIDATE
    result, = data['contracts']
    assert result['expected_sha256'] == hashlib.sha256(EXPECTED).hexdigest()
    assert result['input_sha256'] == hashlib.sha256(WORKLOAD).hexdigest()
    assert not (root / 'BUILD_MUST_NOT_RUN').exists()
    if good:
        assert group['status'] == 'PASS' and result['status'] == 'VERIFIED', group
        assert result['wall_ns'] and all(len(pair) == 2 and min(pair) > 0 for pair in result['wall_ns'])
        hashes = result['command_inputs']
        for name, content in [('original.py', ORIGINAL.encode()), ('catalog_bench', binary.read_bytes())]:
            assert [digest for path, digest in hashes.items() if Path(path).name == name] == [hashlib.sha256(content).hexdigest()]
        assert result['interval'][1] <= BUDGET['max_wall_ratio']
    else:
        assert data['status'] == result['status'] == 'NOT VERIFIED', group
        assert (result['failureKind'], result['stage'], result['leg']) == ('BENCHMARK_INPUT', 'prepare', 'baseline')
        assert result['wall_ns'] == [] and 'interval' not in result and 'catalog_bench' in result['reason']
        assert 'PERFORMANCE REGRESSION' not in json.dumps(report)


def run_frozen_controls():
    with HTTPServer(('127.0.0.1', 0), Transport) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            for good in (False, True):
                with tempfile.TemporaryDirectory(dir='/var/tmp') as scratch:
                    scenario(Path(scratch), server, good)
        finally:
            server.shutdown()


if __name__ == '__main__':
    run_frozen_controls()
