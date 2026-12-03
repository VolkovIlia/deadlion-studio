"""One operator grant on a manual campaign, then model-owned plan, checks and repairs."""
import json
from pathlib import Path
from omp_autonomy_fixture import command, commit, digest, load, run
from omp_stability_smoke import write

NODE = 'tests/test_status_history_writer.py::TestAutomationPath::test_a_lost_race_returns_concurrent_modification_and_writes_no_history'
TERMINAL = 'tests/test_entry_state.py::test_completed_entry_cannot_reopen[False]'
ENTRY = ('from enum import Enum\nclass State(Enum):\n    done = 1\n    todo = 2\n'
         'def update(state, next_state):\n    match state:\n        case State.done: return state\n'
         '        case _: return next_state\n')
VERIFY = ('deadlion_verify', {})


def seed(source, root):
    # pytest imports the application while the controller captures the Git baseline.
    with (source / '.gitignore').open('a') as ignore:
        ignore.write('\n__pycache__/\n.pytest_cache/\n')
    (source / 'tests').mkdir()
    for name in ['inventory', 'actions']:
        (source / f'{name}.py').write_text('def value(): return 42\n')
        (source / 'tests' / f'test_{name}.py').write_text(f'from {name} import value\ndef test_value(): assert value() == 42\n')
    (source / 'actions.py').write_text('def value(): return 42\ndef recover_lost(): return "concurrent_modification", []\n')
    (source / 'tests/test_status_history_writer.py').write_text('from actions import recover_lost\nclass TestAutomationPath:\n'
        '    def test_a_lost_race_returns_concurrent_modification_and_writes_no_history(self):\n'
        '        assert recover_lost() == ("concurrent_modification", [])\n')
    (source / 'entry.py').write_text(ENTRY + 'def value(): return 42\n')
    (source / 'tests/test_entry.py').write_text('from entry import value\ndef test_value(): assert value() == 42\n')
    (source/'tests/test_entry_state.py').write_text('import pytest\nfrom entry import State, update\n'
        '@pytest.mark.parametrize("keep", [False, True])\ndef test_completed_entry_cannot_reopen(keep):\n'
        '    requested = State.done if keep else State.todo\n    assert update(State.done, requested) is State.done\n')
    plan = '# Campaign\nStatus: approved\n\n'
    for ident, name, dep in [('T1','inventory','—'), ('T2','actions','T1'), ('T83','entry','T2')]:
        plan += (f'### {ident}: Verify {name}\nFiles: {name}.py, tests/test_{name}.py\nChange: Preserve public behavior\n'
                 f'Test: Assert the public behavior\nVerify: python3 -m pytest -q tests/test_{name}.py\nDepends: {dep}\n- [ ] done\n\n')
    (source / 'plan.md').write_text(plan)
    commit(source, 'independent scoped behavior checks')
    policy = root / 'policy.json'
    policy.write_text(json.dumps({'checks':[{'name':'inventory','type':'functional','scope':['inventory.py','tests/test_inventory.py'],
        'argv':['python3','-m','pytest','-q','tests/test_inventory.py']}], 'maxCorrections':0}))
    return plan, policy


def delegated(source, env, plugin, server):
    root = source.parent
    original, policy = seed(source, root)
    env = {**env, 'DL_ENGINEERING_POLICY': str(policy)}
    assert run(plugin, source, env, server, {}, 'Summarize this project without edits')['state'] == 'VERIFIED'
    session, = (Path(env['PI_CODING_AGENT_DIR']) / 'sessions').glob('*/*.jsonl')
    slash = lambda cmd: command(source, env, '/deadlion '+cmd, session)
    started = slash('refactor start plan.md')
    assert 'Campaign' in started, started
    assert 'start milestone T1' in slash('refactor begin T1')
    failed = run(plugin,source,env,server,{0:write('inventory.py','def value(): return -1\n')},'Implement T1.',session=session)
    assert failed['state'] == 'INCOMPLETE' and failed['report']['status'] == 'FAIL', failed
    baseline, = (Path(env['XDG_STATE_HOME'])/'deadlion/refactoring').glob('*/global.json')
    pinned = digest(baseline)
    (source/'plan.md').write_text(original.replace('Depends: —\n- [ ] done',
        'Depends: —\n\nФормат T1: `inventory` пишет JSONL.\n\nДля `check` сохраняется исходный хеш.\n- [x] done'))
    proposal = json.loads(slash('refactor automate'))
    assert proposal['status']=='PROPOSAL' and proposal['checks'] and not (source/'inventory.py').read_text().endswith('return 42\n'), proposal
    stale = slash('refactor automate ' + '0'*64)
    assert 'stale' in stale.lower() and 'checkCatalog' not in load(baseline.parent/'plan-state.json'), stale
    result = json.loads(slash('refactor run --plan-checks'))
    assert result['status']=='DELEGATED',result
    finish(source,env,plugin,server,session,failed,baseline,pinned,original)


def finish(source,env,plugin,server,session,failed,baseline,pinned,original):
    bind = ('deadlion_verify', {'action':'bind_invariant','milestone':'T2','path':'actions.py','obligation':'loss_resync',
        'node':NODE,'reason':'Lost update returns concurrent_modification and emits no false history.'})
    fixed = 'def value(): return 6*7\ndef recover_lost(): return "concurrent_modification", []\n'
    terminal = ('deadlion_verify',{'action':'bind_invariant','milestone':'T83','path':'entry.py',
        'obligation':'terminal_state_absorption','node':TERMINAL,'reason':'Terminal entries reject reopen.'})
    # End the model turn at the T2 gap: the controller must dispatch the binding turn.
    steps = {0:write('inventory.py','def value(): return 7*6\n'), 1:VERIFY, 3:bind,
             4:write('actions.py',fixed.replace('return "concurrent_modification", []','return "ok", [1]')),
             5:VERIFY, 6:write('actions.py',fixed), 7:VERIFY, 8:terminal,
             9:write('entry.py',ENTRY + 'def value(): return 40+2\n'), 10:VERIFY, 11:VERIFY}
    offered = []
    def select(step, request):
        action = steps.get(step)
        if action in (bind, terminal):
            tools = [item.get('function', item).get('name') for item in request['tools']]
            offered.append('deadlion_verify' in tools)
            return action if offered[-1] else None
        return action
    verdict = run(plugin,source,env,server,select,'Continue the same campaign.',100,session)
    assert offered == [True, True], 'native verifier not advertised on both binding turns: '+repr(offered)
    assert verdict['state']=='VERIFIED', (verdict,[m[-500:] for m in server.context])
    state=load(baseline.parent/'plan-state.json'); assert state['status']=='COMPLETED' and list(state['results'])==['T1','T2','T83']
    assert state['results']['T1']['task']==failed['task'] and state['results']['T1']['receipt']!=failed['report']['receipt']
    assert digest(baseline)==pinned and (source/'plan.md').read_text()==original
    final=load(verdict['report']['receipt']);assert final['status']=='PASS' and final['baselineHash']==state['baseline']
    assert final['source']==state['checkpoint'] and final['receiptScope']['kind']=='CHANGED_SCOPE'
    t83=load(state['results']['T83']['receipt'])
    assert any(c.get('coverage',{}).get('execution',{}).get('passedNames')==[TERMINAL] for c in t83['checks'])
    t2=load(state['results']['T2']['receipt']); assert any(c.get('coverage',{}).get('execution',{}).get('passedNames')==[NODE] for c in t2['checks']),t2['checks']
    receipts=Path(state['results']['T2']['receipt']).parent.glob('gate-*.json')
    assert any(any(c.get('coverage',{}).get('obligations',{}).get('loss_resync')==NODE and c['status']!='PASS' for c in load(f)['checks']) for f in receipts)
    print('Verified delegated campaign',state['id'],'baseline',state['baseline'],'final receipt',verdict['report']['receipt'],flush=True)
