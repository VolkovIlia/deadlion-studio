import assert from 'node:assert/strict';
import test from 'node:test';
import {execFileSync} from 'node:child_process';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {host} from './campaign-replay-fixture.mjs';
import {activeRefactor} from '../plugins/deadlion/omp/refactor.mjs';
import {automateCampaign} from '../plugins/deadlion/omp/campaign-automation.mjs';
import {read,snapshot} from '../plugins/deadlion/omp/evidence.mjs';
import {catalogForSteps} from '../plugins/deadlion/omp/campaign-check-catalog.mjs';

const stage=(id,path,verify)=>`### ${id}: Preserve ${path}\nFiles: ${path}\nChange: Preserve the public result\nTest: Assert the public value\nVerify: ${verify}\nDepends: —\n\n`;
async function fixture(t){
  const home=await mkdtemp(join(tmpdir(),'scoped-review-')),cwd=join(home,'repo');
  const env={HOME:home,XDG_STATE_HOME:join(home,'state'),PI_CODING_AGENT_DIR:join(home,'agent'),DL_VERDICT_FILE:join(home,'verdict.json')};
  const before=Object.fromEntries([...Object.keys(env),'DL_ENGINEERING_POLICY'].map(k=>[k,process.env[k]]));
  Object.assign(process.env,env); delete process.env.DL_ENGINEERING_POLICY;
  t.after(async()=>{for(const [k,v] of Object.entries(before))if(v===undefined)delete process.env[k];else process.env[k]=v; await rm(home,{recursive:true,force:true});});
  for(const dir of ['tests','projects/other/tests'])await mkdir(join(cwd,dir),{recursive:true});
  for(const name of ['one','two','three']){
    await writeFile(join(cwd,name+'.py'),'def value(): return 42\n');
    await writeFile(join(cwd,'tests/test_'+name+'.py'),`from ${name} import value\ndef test_value(): assert value() == 42\n`);
  }
  await writeFile(join(cwd,'projects/other/tests/test_other.py'),'def test_value(): raise AssertionError("wrong component")\n');
  await writeFile(join(cwd,'package.json'),'{"scripts":{"test":"exit 90"}}');
  await writeFile(join(cwd,'plan.md'),'Status: active\n\n'+stage('T1','one.py','pytest tests/test_one.py')+
    stage('T2','two.py','npm test')+stage('T3','three.py','sh scripts/deploy.sh'));
  const git=(...args)=>execFileSync('git',['-C',cwd,'-c','user.name=Fixture','-c','user.email=f@test',...args]);
  git('init','-q');git('add','.');git('commit','-qm','baseline');
  const client=host(cwd); await client.prompt('Implement the plan.');
  assert.match((await client.verify('campaign',{plan:'plan.md'})).next,/Milestone T1/);
  await writeFile(join(cwd,'one.py'),'def value(): return 6*7\n');
  assert.equal((await client.verify('verify')).status,'PASS');
  return {client,cwd};
}

test('review substitutes one scoped original node, not host execution, and keeps prior receipts',async t=>{
  const {client,cwd}=await fixture(t), {ctx}=client;
  const before=(await activeRefactor(cwd)).current;
  const request={milestone:'T2',path:'two.py',node:'tests/test_two.py::test_value'};
  const preview=req=>automateCampaign(ctx,{request:req});
  await assert.rejects(preview({...request,milestone:'T3',path:'three.py'}),/original.*suite/i);
  await assert.rejects(preview({...request,node:'projects/other/tests/test_other.py::test_value'}),/component/i);
  const review=await preview(request);
  assert.equal(review.replacement.originalVerify,'npm test');assert.equal(review.replacement.originalStatus,'NOT RUN');
  assert.deepEqual(review.checks[0].scope,['two.py']);
  const stages=[before.steps.T2], tree=await snapshot(cwd);
  assert.ok((await catalogForSteps((await activeRefactor(cwd)).current,stages,tree)).missing.length);
  await assert.rejects(automateCampaign(ctx,{approval:'0'.repeat(64)}),/stale/i);
  assert.equal((await automateCampaign(ctx,{approval:review.challenge})).status,'DELEGATED');
  const after=(await activeRefactor(cwd)).current;
  assert.deepEqual(after.results,before.results);assert.equal(after.baseline,before.baseline);
  const scoped=await catalogForSteps(after,stages,tree); assert.deepEqual(scoped.missing,[]);
  assert.deepEqual(scoped.checks[0].argv,['python3','-m','pytest','-v',request.node]);
  assert.ok((await catalogForSteps(after,[before.steps.T3],tree)).missing.length);
  const resumed=host(cwd,client.branch);assert.match(await resumed.prompt('Continue the same campaign.'),/T2/);
  await writeFile(join(cwd,'two.py'),'def value(): return 40+2\n');
  const result=await resumed.verify('verify');assert.equal(result.status,'PASS',JSON.stringify(result));
  const verified=await read(result.receipt);
  const check=verified.checks.find(c=>c.coverage?.execution?.passedNames?.includes(request.node));
  assert.equal(check.status,'PASS');assert.deepEqual(check.coverage.paths,['two.py']);assert.match(check.name,/npm test.*NOT RUN/);
  assert.equal(verified.receiptScope.kind,'CHANGED_SCOPE');
  await writeFile(join(cwd,'tests/test_two.py'),'def test_value(): return\n');
  assert.ok((await catalogForSteps(after,stages,await snapshot(cwd))).missing.length);
});
