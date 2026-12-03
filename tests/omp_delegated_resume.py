"""Migrate a T1-only campaign between milestones, preserving accepted receipt bytes."""
from pathlib import Path
import json
from omp_autonomy_fixture import command, digest, load, run
from omp_delegated_campaign import seed, write, NODE, VERIFY


def delegated_resume(source, env, plugin, server):
    original, policy = seed(source, source.parent)
    # Only two milestones are needed to exercise migration after the first was accepted.
    from omp_autonomy_fixture import commit
    (source/'plan.md').write_text(original.split('### T83:')[0])
    commit(source, 'two-stage migration control')
    env = {**env, 'DL_ENGINEERING_POLICY':str(policy)}
    assert run(plugin,source,env,server,{},'Summarize the repository.')['state']=='VERIFIED'
    session, = Path(env['PI_CODING_AGENT_DIR'],'sessions').glob('*/*.jsonl')
    slash=lambda cmd:command(source,env,'/deadlion '+cmd,session)
    assert 'Campaign' in slash('refactor start plan.md')
    assert 'T1' in slash('refactor begin T1')
    t1=run(plugin,source,env,server,{0:write('inventory.py','def value(): return 7*6\n')},'Implement inventory.',session=session)
    assert t1['state']=='VERIFIED' and t1['milestone']=='T1',t1
    current,=Path(env['XDG_STATE_HOME'],'deadlion/refactoring').glob('*/plan-state.json')
    before=load(current); receipt=Path(before['results']['T1']['receipt']); receipt_hash=digest(receipt)
    assert 'NOT VERIFIED' in slash('refactor run') and not (current.parent/'active.json').exists()
    # Resume the same saved session in a process that did not inherit the
    # original launch environment. The grant still names the original policy.
    del env['DL_ENGINEERING_POLICY']
    assert json.loads(slash('refactor run --plan-checks'))['status']=='DELEGATED'
    assert json.loads(slash('refactor run --plan-checks'))['status']=='ALREADY DELEGATED'
    steps={0:('deadlion_verify',dict(action='bind_invariant',milestone='T2',path='actions.py',obligation='loss_resync',
                  node=NODE,reason='The lost writer cannot append history.')),1:write('actions.py','def value(): return 6*7\n'
                  'def recover_lost(): return "concurrent_modification", []\n'),2:VERIFY,3:VERIFY}
    verdict=run(plugin,source,env,server,steps,'Continue.',60,session)
    assert verdict['state']=='VERIFIED' and verdict['scope']=='mission',verdict
    after=load(current); final=load(verdict['report']['receipt'])
    assert before['id']==after['id']==verdict['mission'] and before['baseline']==after['baseline']==final['baselineHash']
    assert after['results']['T1']==before['results']['T1'] and digest(receipt)==receipt_hash
    assert final['source']==after['checkpoint'] and final['receiptScope']['kind']=='CHANGED_SCOPE'
    print('Migrated after accepted T1:',after['id'],'final receipt',verdict['report']['receipt'],flush=True)
