"""A pinned project-level grant needs no operator command at campaign start or handoff."""
from pathlib import Path
import json
from omp_autonomy_fixture import load, run
from omp_delegated_campaign import seed, write, NODE, TERMINAL, ENTRY, VERIFY


def standing(source, env, plugin, server):
    _,policy = seed(source, source.parent)
    record = load(policy)
    record['autonomousPlanChecks'] = {'root':str(source.resolve()),'plan':'plan.md'}
    policy.write_text(json.dumps(record))
    before = policy.read_bytes()
    env = {**env, 'DL_ENGINEERING_POLICY':str(policy)}
    fix = 'def value(): return 6*7\ndef recover_lost(): return "concurrent_modification", []\n'
    def bind(id, path, obligation, node, reason):
        return ('deadlion_verify',dict(action='bind_invariant', milestone=id, path=path, obligation=obligation,node=node,reason=reason))
    actions = [('deadlion_verify', {'action':'campaign','path':'plan.md'}),write('inventory.py','def value(): return 7*6\n'), VERIFY,
               bind('T2','actions.py','loss_resync',NODE,'No false history for a lost update.'), write('actions.py',fix), VERIFY,
               bind('T83','entry.py','terminal_state_absorption',TERMINAL,'A completed entry cannot be reopened.'),
               write('entry.py', ENTRY+'def value(): return 41+1\n'), VERIFY, VERIFY]
    verdict = run(plugin, source, env, server, dict(enumerate(actions)), 'Implement and verify the full plan autonomously.',100)
    assert verdict['state']=='VERIFIED' and verdict['scope']=='mission', verdict
    statepath, = Path(env['XDG_STATE_HOME'],'deadlion/refactoring').glob('*/plan-state.json')
    state=load(statepath); assert state['status']=='COMPLETED' and list(state['results'])==['T1','T2','T83'],state
    final = load(verdict['report']['receipt'])
    assert policy.read_bytes()==before and final['baselineHash']==state['baseline']
    assert final['receiptScope']['kind']=='CHANGED_SCOPE' and final['source']==state['checkpoint']
    print('Autonomous launch: no slash commands;', state['id'], verdict['report']['receipt'], flush=True)
