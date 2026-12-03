"""Drive the real catalog gate and read the persisted check, not terminal progress."""
import json
import os
from pathlib import Path
import subprocess

import pytest

from test_pytest_capsule import python  # Disposable pinned venv with pytest, no installs.


ROOT = Path(__file__).resolve().parents[1]
FILE = 'tests/test_score.py'
CLASS = FILE + '::TestScore'
SUITE = '''from pathlib import Path
import os
import pytest
from score import score

class TestScore:
    @pytest.mark.parametrize('value', [1, 2])
    def test_score(self, value):
        assert score(value) == value
        assert not Path('outside.py').exists()
        assert not Path('ignored').exists()
        assert 'QUIET_PRIVATE_TOKEN' not in os.environ

def test_unrelated():
    pytest.fail('not in the approved selection')
'''
DRIVER = '''
import {openTask,read,save} from './plugins/deadlion/omp/evidence.mjs';
import {verify} from './plugins/deadlion/omp/gate.mjs';
import {activeRefactor,startRefactor,bindMilestone} from './plugins/deadlion/omp/refactor.mjs';
import {activateMilestone,state} from './plugins/deadlion/omp/refactor-state.mjs';
import {attachCatalogGrant,prepareCatalogGrant} from './plugins/deadlion/omp/campaign-check-catalog.mjs';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
const {cwd,entry,edits}=JSON.parse(process.argv[1]);
const ctx={cwd,sessionManager:{getSessionId:()=>'quiet-campaign-test'}};
const origin=await openTask(ctx,'Implement the campaign');
await startRefactor(ctx,'plan.md',origin);
const {directory,current}=await activeRefactor(cwd);
attachCatalogGrant(current,await prepareCatalogGrant(origin,current,[entry]));
await save(state(directory),current);
const task=await openTask(ctx,'Implement T1');
await bindMilestone(ctx,'T1',task); await activateMilestone(ctx,task);
for(const [p,text] of Object.entries(edits))await writeFile(join(cwd,p),text);
const result=await verify(task,undefined,Infinity);
const data=await read(result.receipt);
console.log(JSON.stringify({check:data.checks.find(c=>c.name==='plan: quiet'),scope:result.receiptScope,failures:result.failures}));
'''


def exercise(tmp_path, python, target=CLASS, *, edits=None, suite=SUITE, invariant=False, flags=('-q',), config='-q'):
    cwd = tmp_path / 'checkout'
    (cwd / 'tests').mkdir(parents=True)
    paths = ['score.py', FILE, 'candidate.py']
    argv = [str(python), '-m', 'pytest', *flags, target]
    entry = dict(name='quiet', type='invariant' if invariant else 'functional', cwd='.',
                 milestones=['T1'], scope=paths, argv=argv)
    if invariant:
        entry.update(invariants=[target])
    plan = ('Status: active\n\n### T1: Preserve scores\nFiles: ' + ', '.join(paths) +
            '\nChange: Preserve score\nTest: Check score\nVerify: python -m pytest -q ' + target + '\nDepends: —\n')
    files = {'plan.md': plan, '.gitignore': 'ignored/\n__pycache__/\n.pytest_cache/\n',
             'score.py': 'def score(value): return value\n', FILE: suite, 'pytest.ini': '[pytest]\naddopts = ' + config + '\n'}
    for name, text in files.items():
        (cwd / name).write_text(text)
    for args in (['init', '-q'], ['add', '.'], ['-c', 'user.name=Fixture', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'checkpoint']):
        subprocess.run(['git', *args], cwd=cwd, check=True)
    (cwd / 'ignored').mkdir()
    (cwd / 'ignored' / 'private.key').write_text('never read')
    (cwd / 'outside.py').write_text('unrelated untracked data')
    policy = tmp_path / 'policy.json'
    policy.write_text('{}')
    env = dict(os.environ, XDG_STATE_HOME=str(tmp_path / 'state'), XDG_CACHE_HOME=str(tmp_path / 'cache'),
               DL_ENGINEERING_POLICY=str(policy), QUIET_PRIVATE_TOKEN='private', PYTEST_ADDOPTS='--collect-only')
    request = dict(cwd=str(cwd), entry=entry, edits=edits or {})
    out = subprocess.run(['node', '--input-type=module', '-e', DRIVER, json.dumps(request)], env=env,
                         cwd=ROOT, capture_output=True, text=True, timeout=45)
    assert out.returncode == 0, out.stderr
    return json.loads(out.stdout)


@pytest.mark.parametrize('kind', ['UNCHANGED_CHECKOUT', 'CHANGED_SCOPE'])
def test_quiet_class_counts_current_candidate_without_touching_checkout(tmp_path, python, kind):
    edits = {} if kind == 'UNCHANGED_CHECKOUT' else {'score.py': 'from candidate import score\n',
                                                    'candidate.py': 'def score(value): return value\n'}
    result = exercise(tmp_path, python, edits=edits)
    check = result['check']
    assert check['status'] == 'PASS', check
    assert '2 passed' not in check['data']['stdout']
    assert check['coverage']['execution'] == dict(source='pytest phase report', passed=2, incomplete=False,
                                                  passedNames=[CLASS + f'::test_score[{n}]' for n in (1, 2)])
    assert result['scope']['kind'] == kind
    assert result['scope']['executedRequiredChecks'] == 1


def test_named_parameter_invariant_has_exact_id_despite_quiet_config(tmp_path, python):
    node = CLASS + '::test_score[2]'
    check = exercise(tmp_path, python, node, invariant=True, flags=['-v'], config='-qqq')['check']
    assert check['status'] == 'PASS', check
    assert check['coverage']['execution']['passedNames'] == [node]


@pytest.mark.parametrize('body,flags,kind', [
    ('assert False', ['-q', '-x'], 'TEST_ASSERTION'),
    ('pytest.skip("not exercised")', ['-q'], None),
    ('pytest.xfail("not exercised")', ['-q'], None),
    ('import missing_dependency_for_quiet_trial', ['-q'], None),
    ('from missing_lazy_quiet_dependency import value', ['-q'], None),
    ('assert True', ['-q', '-o', 'usefixtures=missing_fixture'], None),
    ('assert True', ['-q', '-k', 'no_such_test'], None),
    ('assert True', ['-q', '--collect-only'], None),
])
def test_red_is_only_a_genuine_test_call(tmp_path, python, body, flags, kind):
    prefix = 'import pytest\n' if not body.startswith('import') else body + '\n'
    suite = prefix + 'class TestScore:\n    def test_score(self):\n        ' + body + '\n'
    result = exercise(tmp_path, python, suite=suite, flags=flags)
    check = result['check']
    assert check['status'] != 'PASS', check
    failure = next(f for f in result['failures'] if f['name'] == 'plan: quiet')
    assert failure.get('failureKind') == kind, failure
    if kind:
        assert check['status'] == 'FAIL' and CLASS + '::test_score' in failure['reason']


def test_untriggered_skip_marker_still_requires_and_counts_real_calls(tmp_path, python):
    suite = SUITE.replace('class TestScore:', '@pytest.mark.skipif(False, reason="platform-specific")\nclass TestScore:')
    check = exercise(tmp_path, python, suite=suite)['check']
    assert check['status'] == 'PASS', check
    assert check['coverage']['execution']['passed'] == 2


def test_config_cannot_extend_the_explicit_test_selection(tmp_path, python):
    suite = SUITE.replace("pytest.fail('not in the approved selection')", 'assert True')
    check = exercise(tmp_path, python, suite=suite, config='-q ' + FILE + '::test_unrelated')['check']
    assert check['status'] == 'NOT VERIFIED', check


@pytest.mark.parametrize('expression,phase,node', [
    ('value + 1', 'original-tests', 'test_score'),
    ('value if value < 3 else 0', 'candidate', 'test_three'),
])
def test_differential_repair_points_to_candidate_not_expected_red(tmp_path, python, expression, phase, node):
    addition = '    def test_three(self):\n        assert score(3) == 4\n\n'
    edits = {FILE: SUITE.replace('def test_unrelated():', addition + 'def test_unrelated():'),
             'score.py': f'def score(value): return {expression}\n'}
    result = exercise(tmp_path, python, edits=edits)
    check = result['check']
    assert check['phase'] == phase and check['status'] == 'FAIL', check
    failure = next(f for f in result['failures'] if f['name'] == 'plan: quiet')
    assert failure['failureKind'] == 'TEST_ASSERTION'
    assert CLASS + '::' + node in failure['reason']


def test_partial_run_counts_only_the_tests_that_completed(tmp_path, python):
    suite = SUITE.replace('assert score(value) == value', 'assert score(value) == 1')
    check = exercise(tmp_path, python, suite=suite)['check']
    assert check['status'] == 'FAIL'
    assert check['coverage']['execution'] == dict(source='pytest phase report', passed=1, incomplete=True,
                                                  passedNames=[CLASS + '::test_score[1]'])
