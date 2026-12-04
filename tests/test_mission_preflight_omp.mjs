import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startMission } from '../plugins/deadlion/omp/mission.mjs';
import { read, save, digest } from '../plugins/deadlion/omp/evidence.mjs';

const stage = (id,path,required='') => `### ${id}: update\nFiles: ${path}\nChange: Update implementation\nTest: suite\nVerify: suite\nDepends: —\n${required && 'Required: '+required}\n`;
async function fixture(t, plan, policy) {
  const root = await mkdtemp(join(tmpdir(),'dl-preflight-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const prior=process.env.DL_VERDICT_FILE;
  process.env.DL_VERDICT_FILE=join(root,'verdict.json');
  t.after(()=>{if(prior===undefined) delete process.env.DL_VERDICT_FILE; else process.env.DL_VERDICT_FILE=prior;});
  await writeFile(join(root,'plan.md'),'Status: active\n\n'+plan);
  const baseline = {root,files:{'src.py':[], 'client.js':[]}};
  await save(join(root,'baseline.json'),baseline);
  return {id:'fixture',goal:'update',root,cwd:root,directory:root,baselineHash:digest(JSON.stringify(baseline)),policy,
    policySource:policy.checks?'operator file':'none',receipts:[]};
}
const suite=(scope, overrides={})=>({name:'suite',argv:['node','--test'],type:'functional',scope,...overrides});
const noBaseline=()=>assert.fail('preflight must never invoke project checks here');
const run=(task,fullCheck)=>startMission({fullCheck},task,{cwd:task.root},'plan.md');

test('pinned none refuses the campaign before baseline verification, including after restart',async t=>{
  const task=await fixture(t,stage('T1','src.py'),{});
  const text=await run(task,()=>assert.fail('ran baseline with no approved checks'));
  assert.match(text,/WAITING · NOT VERIFIED/);
  assert.match(text,/T1.*src\.py.*functional/i);
  assert.match(text,/action=setup.*action=new.*action=campaign/i);
  assert.equal((await read(join(task.directory,'task.json'))).preflightBlocker,text);
});

test('wrong check type, insufficient interface scope and unmapped invariant are distinct',async t=>{
  const task=await fixture(t,stage('T1','client.js')+stage('T2','schemas/api.proto')+stage('T3','src.py'),{
    checks:[suite(['.'],{argv:['cargo','test','--lib']}),suite(['src.py'],{name:'python'})]});
  await writeFile(join(task.root,'src.py'),'queue.enqueue(item)\noccupancy = 1\n');
  const text=await run(task,()=>assert.fail('ran a project check before resolving scope'));
  assert.match(text,/T1.*client\.js.*functional/i);
  assert.match(text,/T2.*schemas\/api\.proto/);
  assert.match(text,/T3.*src\.py.*queue_occupancy/);
});

test('an independently eligible stage can reach baseline, but failed baseline cannot launch implementation',async t=>{
  const task=await fixture(t,stage('T1','client.js','plan: absent')+stage('T2','src.py'),{checks:[suite(['src.py'])]});
  let called=0;
  const text=await run(task,()=>{called++;return {status:'FAIL',failures:[{name:'plan: suite',status:'FAIL',reason:'assertion failed'}]};});
  assert.equal(called,1);
  assert.match(text,/WAITING · NOT VERIFIED/);
  assert.match(text,/baseline.*plan: suite.*assertion failed/is);
  assert.equal((await read(join(task.directory,'task.json'))).state,'WAITING');
});

test('policy schedule, exact artifacts and pinned oracle use distinct eligibility rules', async t=>{
  const task=await fixture(t,stage('T1','src.py','plan: suite')+stage('T2','client.js'),{
    checks:[suite(['src.py'],{eligibleFrom:'T2'})]});
  assert.match(await run(task,noBaseline),/T1.*src\.py.*plan: suite.*eligibleFrom T2/);
  await writeFile(join(task.root,'plan.md'),'Status: active\n'+stage('T1','.deadlion/policy.json'));
  task.policy={checks:[suite(['.']),suite(['.deadlion/policy.json'],{name:'presence',type:'artifact',
    argv:['test','-e','.deadlion/policy.json'],requirement:'Valid JSON schema'})]};
  assert.match(await run(task,noBaseline),/exact executable artifact check[\s\S]*not a presence check/);
  await writeFile(join(task.root,'plan.md'),'Status: active\n'+stage('T1','src.py'));
  task.policy={performancePaths:['src.py'],checks:[suite(['.'])]};
  assert.match(await run(task,noBaseline),/src\.py.*approved performance contract/);
});

test('a delayed check does not make an uncovered prerequisite actionable',async t=>{
  const later=stage('T2','src.py').replace('Depends: —','Depends: T1');
  const task=await fixture(t,stage('T1','src.py')+later,{checks:[suite(['src.py'],{eligibleFrom:'T2'})]});
  const text=await run(task,noBaseline);
  assert.match(text,/T1.*not yet eligible.*T2/);
  assert.doesNotMatch(text,/complete eligible/i);
});

async function dag(t, initial = 42, lostUpdate = false) {
  const {execFileSync}=await import('node:child_process');
  const {mkdir}=await import('node:fs/promises');
  const {host}=await import('./campaign-replay-fixture.mjs');
  const root=await mkdtemp(join(tmpdir(),'dl-preflight-dag-')),cwd=join(root,'repo');
  const env={HOME:join(root,'home'), XDG_STATE_HOME:join(root,'state'), PI_CODING_AGENT_DIR:join(root,'agent'),
    PI_CONFIG_DIR:join(root,'config'), DL_VERDICT_FILE:join(root,'verdict.json'), DL_ENGINEERING_POLICY:join(root,'policy.json')};
  const previous=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
  Object.assign(process.env,env);
  t.after(async()=>{for(const [k,v] of Object.entries(previous)) if(v===undefined) delete process.env[k]; else process.env[k]=v;
    await rm(root,{recursive:true,force:true});});
  await mkdir(cwd);
  const first=stage('T1','client.js');
  await writeFile(join(cwd,'plan.md'),'Status: active\n'+(lostUpdate?first.replace('Verify: suite','Verify: npm test'):first)+stage('T2','src.py','plan: suite'));
  const recover='def recover_lost(): return "concurrent_modification", []\n';
  await writeFile(join(cwd,'src.py'),`answer = ${initial}\n`+(lostUpdate?recover:''));
  if(lostUpdate){
    await mkdir(join(cwd,'tests'));
    await writeFile(join(cwd,'tests/test_reconnect.py'),'from src import recover_lost\n'+
      'def test_reconnect(): assert recover_lost() == ("concurrent_modification", [])\n');
  }
  await writeFile(join(cwd,'client.js'),'let answer = 42;\n');
  await writeFile(env.DL_ENGINEERING_POLICY,JSON.stringify({checks:[suite(['src.py'],{argv:['python3','-I','-c',
    'from runpy import run_path; assert run_path("src.py")["answer"] == 42']})]}));
  const git=(...args)=>execFileSync('git',['-C',cwd,...args]);
  git('init','-q');git('add','.');git('-c','user.name=Fixture','-c','user.email=fixture@test','commit','-qm','initial');
  const client=host(cwd);
  await client.prompt('Implement the plan.');
  return {client,cwd};
}

test('changed checkout cannot execute a host suite as the original campaign baseline',async t=>{
  const {client,cwd}=await dag(t);
  await writeFile(join(cwd,'src.py'),'answer = -1\n');
  client.controller.fullCheck=()=>assert.fail('executed a host suite before the checkout was restored');
  assert.match((await client.verify('campaign',{path:'plan.md'})).next,/WAITING · NOT VERIFIED[\s\S]*checkout changed/i);
});

test('a failing original functional baseline retains the real receipt without starting a campaign', async t=>{
  const {client,cwd}=await dag(t,41);
  const result=await client.verify('campaign',{path:'plan.md'});
  assert.match(result.next,/WAITING · NOT VERIFIED[\s\S]*Baseline.*plan: suite: FAIL/);
  const task=await client.controller.taskFor(client.ctx);
  const receipt=await read(task.last.receipt);
  assert.equal(receipt.checks.find(c=>c.name==='plan: suite').status,'FAIL');
  const {activeRefactor}=await import('../plugins/deadlion/omp/refactor.mjs');
  assert.equal((await activeRefactor(cwd)).current,undefined);
});

test('replay, status, explicit run and bind share the same preflight after the covered branch passes', async t=>{
  const {host}=await import('./campaign-replay-fixture.mjs');
  const {activeRefactor,createBoundMilestone,refactorStatus}=await import('../plugins/deadlion/omp/refactor.mjs');
  const {authorizeCampaignRun,selectManualMilestone}=await import('../plugins/deadlion/omp/campaign-replay.mjs');
  const {client,cwd}=await dag(t);
  const result=await client.verify('campaign',{path:'plan.md'});
  assert.match(result.next,/Milestone T2/);
  assert.match(result.next,/T1.*client\.js.*functional/);
  await writeFile(join(cwd,'src.py'),'answer = 6 * 7\n');
  const accepted=await client.verify('verify');
  assert.equal(accepted.status,'PASS',JSON.stringify(accepted.receipt ? (await read(accepted.receipt)).checks : accepted));
  assert.match(accepted.next,/WAITING · NOT VERIFIED[\s\S]*T1.*client\.js/);
  const {current}=await activeRefactor(cwd);
  assert.equal((await read(current.results.T2.receipt)).status,'PASS');
  const problem=/T1.*client\.js.*functional/;
  assert.match(await refactorStatus(client.ctx),problem);
  assert.match(await host(cwd,client.branch).prompt('Continue'),problem);
  await assert.rejects(authorizeCampaignRun(client.ctx),problem);
  await assert.rejects(selectManualMilestone(client.ctx,'T1'),problem);
  await assert.rejects(createBoundMilestone(client.ctx,'Implement T1','T1',false),problem);
});

test('only the owning clean autonomous handoff upgrades a pre-catalog campaign',async t=>{
  const {activeRefactor}=await import('../plugins/deadlion/omp/refactor.mjs');
  const {classifyCampaign}=await import('../plugins/deadlion/omp/campaign-replay.mjs');
  const {state}=await import('../plugins/deadlion/omp/refactor-state.mjs');
  const {client,cwd}=await dag(t,42,true);
  assert.match((await client.verify('campaign',{path:'plan.md'})).next,/loss_resync/);
  const {directory,current}=await activeRefactor(cwd), reference={directory,campaign:current.id};
  delete current.bootstrapVersion;
  delete current.checkCatalog; // Durable state of the older verifier at this same clean checkpoint.
  await save(state(directory),current);
  const {ctx}=client;
  await classifyCampaign(ctx,reference,undefined,{reconsider:false});
  await classifyCampaign({...ctx,sessionManager:{getSessionId:()=>'other'}},reference);
  assert.equal((await read(state(directory))).checkCatalog,undefined);
  const owned=await classifyCampaign(ctx,reference);
  assert.ok(owned.reason.includes('npm test'));
  const {catalogForSteps}=await import('../plugins/deadlion/omp/campaign-check-catalog.mjs');
  const upgraded=await read(state(directory));
  const root=await catalogForSteps(upgraded,[upgraded.steps.T1],{files:{}});
  assert.deepEqual(root.checks,[]);
  assert.ok(root.missing.some(row=>row.step==='T1' && row.reason.includes('npm test')));
  assert.ok(owned.bindable.some(row=>row.milestone==='T2' && row.obligation==='loss_resync'));
  assert.equal((await read(state(directory))).baseline,current.baseline);
});
