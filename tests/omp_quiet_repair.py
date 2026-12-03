"""One operator prompt; unchanged → implement → genuine pytest failure → repair → final."""
import json
from pathlib import Path
from omp_autonomy_fixture import commit, load, run
from omp_stability_smoke import write


TEST = '''import time
import pytest
from verification import phase

class TestTaskVerificationService:
    @pytest.mark.parametrize('value', range(7))
    def test_phase(self, value):
        actual = phase(value)
        if actual != value:
            time.sleep(5)  # Force the failing check past the synchronous collection window.
        assert actual == value
'''
NODE = 'tests/test_verification.py::TestTaskVerificationService'
VERIFY = ('deadlion_verify', {})


def quiet_repair(source, env, plugin, server):
    (source / 'tests').mkdir()
    (source / 'verification.py').write_text('def phase(value): return value\n')
    (source / 'tests/test_verification.py').write_text(TEST)
    (source / 'pytest.ini').write_text('[pytest]\naddopts = -q\n')
    with (source / '.gitignore').open('a') as ignored:
        ignored.write('\n__pycache__/\n.pytest_cache/\n')
    (source / 'plan.md').write_text('# Verification\nStatus: active\n\n### T18: Preserve phase\nFiles: verification.py\n'
        'Change: Preserve phase values using an integer conversion\nTest: All seven values retain their phase\n'
        f'Verify: python3 -m pytest -q {NODE}\nDepends: —\n')
    commit(source, 'approved phase behavior, tests and scope')
    policy = source.parent / 'policy.json'
    policy.write_text(json.dumps({'autonomousPlanChecks':{'root':str(source.resolve()),'plan':'plan.md'},'maxCorrections':3}))
    attempted = set()

    def steps(i, request):
        text = json.dumps(request['messages'], ensure_ascii=False)
        if i == 0:
            return 'deadlion_verify', {'action':'campaign', 'path':'plan.md'}
        if 'candidate' not in attempted and 'Implement the registered change for T18' in text:
            attempted.add('candidate')
            return write('verification.py','def phase(value): return int(value) if value else -1\n')
        if attempted == {'candidate'}:
            attempted.add('worker')
            return 'deadlion_verify', {'action':'operation','op':'start'}
        repair = 'IMPLEMENTATION · CORRECT. candidate: test call failed: '+NODE+'::test_phase'
        if 'worker' in attempted and 'repair' not in attempted and repair in text:
            attempted.add('repair')
            return write('verification.py','def phase(value): return int(value)\n')
        if 'repair' in attempted and request['messages'][-1]['role'] == 'tool':
            return VERIFY
        # No unconditional fix, collect, or user prompt: only the controller can request repair.

    verdict = run(plugin,source,{**env,'DL_ENGINEERING_POLICY':str(policy)},server,steps,'Complete the approved campaign.',95)
    assert verdict['state']=='VERIFIED' and verdict['scope']=='mission', (verdict,attempted)
    state_path, = Path(env['XDG_STATE_HOME'],'deadlion/refactoring').glob('*/plan-state.json')
    current=load(state_path); assert current['status']=='COMPLETED' and set(current['results'])=={'T18'}
    receipt=Path(current['results']['T18']['receipt']); proof=load(receipt)
    check=next(c for c in proof['checks'] if c['name']=='plan: T18 Verify 1')
    assert proof['receiptScope']['kind']=='CHANGED_SCOPE' and check['coverage']['execution']['passed']==7, check
    jobs=[load(p) for p in (receipt.parent/'operations').glob('*.json')]
    failed=next(j for j in jobs if j.get('collected') and j['report']['status']=='FAIL')
    assert any(f.get('failureKind')=='TEST_ASSERTION' and NODE+'::test_phase' in f['reason'] for f in failed['report']['failures'])
    assert failed['source']!=proof['source'] and load(verdict['report']['receipt'])['source']==proof['source']
    assert (source/'tests/test_verification.py').read_text()==TEST
    print('T18 quiet pytest: genuine FAIL, autonomous implementation repair, seven passes, final receipt.',flush=True)
