import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {campaign,connected,host} from './campaign-replay-fixture.mjs';
import {state} from '../plugins/deadlion/omp/refactor-state.mjs';
import {reviewTools,setupAction} from '../plugins/deadlion/omp/agent-workflow.mjs';
import {projectPolicy} from '../plugins/deadlion/omp/setup.mjs';
import {read,save,stateHome} from '../plugins/deadlion/omp/evidence.mjs';

async function fixture(t){
  const dir=await mkdtemp(join(tmpdir(),'dl-agent-control-')), cwd=join(dir,'repo'), leaf=join(cwd,'projects','widget');
  const keys=['XDG_STATE_HOME','DL_ENGINEERING_POLICY','DL_VERDICT_FILE'], prior=keys.map(k=>process.env[k]);
  process.env.XDG_STATE_HOME=join(dir,'state');delete process.env.DL_ENGINEERING_POLICY;delete process.env.DL_VERDICT_FILE;
  t.after(async()=>{keys.forEach((k,i)=>prior[i]===undefined?delete process.env[k]:process.env[k]=prior[i]);await rm(dir,{recursive:true,force:true});});
  await mkdir(leaf,{recursive:true});await writeFile(join(cwd,'package.json'),'{"scripts":{"test":"node --test"}}');
  await writeFile(join(leaf,'Makefile'),'test:\n\t@echo unapproved > ran\n');await writeFile(join(leaf,'app.py'),'value=1\n');
  const git=(...args)=>execFileSync('git',['-C',cwd,...args]);git('init','-q');git('add','.');git('-c','user.email=test@fixture','-c','user.name=Test','commit','-qm','seed');
  return {cwd,leaf,ctx:{cwd,agent:{kind:'main'},hasUI:true,ui:{}}};
}
async function grantSetup(ctx, args = {action:'approve_setup'}) {
  const proposal = await setupAction(ctx, args);
  return setupAction(ctx, {...args, approval:proposal.challenge});
}

test('host setup binds approval to an exact component proposal without a plugin dialog',async t=>{
  const {ctx,cwd,leaf}=await fixture(t), request={action:'approve_setup'};
  ctx.ui.askDialog=()=>assert.fail('plugin must not open an approval dialog');
  const discovery=await setupAction(ctx,{action:'setup'});
  assert.deepEqual(discovery.suites.map(s=>s.cwd),['.','projects/widget']);
  const policy=()=>projectPolicy(cwd,stateHome());
  const proposal=await setupAction(ctx,request);
  assert.equal(proposal.status,'PROPOSAL');
  assert.equal(proposal.checks[0].cwd,'projects/widget');
  assert.equal((await setupAction(ctx,{...request,approval:'stale'})).status,'PROPOSAL');
  assert.deepEqual(await policy(),{});
  assert.equal((await setupAction(ctx,{...request,approval:proposal.challenge})).status,'AUTHORIZED');
  assert.deepEqual((await policy()).checks.map(c=>c.scope),[['projects/widget']]);
  assert.equal((await setupAction(ctx,request)).status,'ALREADY AUTHORIZED');
  await assert.rejects(setupAction(ctx,{...request,components:'{"1":["."]}'}),/concrete/);
  await assert.rejects(setupAction(ctx,{...request,components:'{"2":["package.json"]}'}),/concrete/);
  await assert.rejects(readFile(join(leaf,'ran')),{code:'ENOENT'});
});

test('a stale setup challenge cannot approve edited commands',async t=>{
  const {ctx,cwd,leaf}=await fixture(t), request={action:'approve_setup'};
  const proposal=await setupAction(ctx,request);
  await writeFile(join(leaf,'Makefile'),'test:\n\t@false\n');
  const again=await setupAction(ctx,{...request,approval:proposal.challenge});
  assert.equal(again.status,'PROPOSAL');
  assert.notEqual(again.challenge,proposal.challenge);
  assert.deepEqual(await projectPolicy(cwd,stateHome()),{});
});

test('new adopts existing setup at a blocked preflight, not edits or a fresh budget',async t=>{
  const {ctx,cwd,leaf}=await fixture(t);const client=host(cwd);await client.prompt('Implement the local plan');
  const refused=await client.verify('campaign',{path:'missing-plan.md'});assert.equal(refused.state,'WAITING');
  const before=await client.controller.taskFor(client.ctx), old=await readFile(join(before.directory,'baseline.json'));
  before.analysisMs=4500;await grantSetup(ctx);
  await writeFile(join(leaf,'app.py'),'value=2\n');await assert.rejects(client.verify('new'),/rebaseline/);
  await writeFile(join(leaf,'app.py'),'Status: active\n\n### T1: Repair\nFiles: app.py\nChange: Fix\nTest: Existing behavior\nVerify: make test\nDepends: —\n');
  await assert.rejects(client.verify('new',{plan:'projects/widget/app.py'}),/rebaseline/);
  assert.equal((await client.controller.taskFor(client.ctx)).id,before.id);
  await writeFile(join(leaf,'app.py'),'value=1\n');const response=await client.verify('new');const after=await client.controller.taskFor(client.ctx);
  assert.equal(response.task,after.id);assert.notEqual(after.id,before.id);assert.ok(after.analysisMs<=4500);assert.equal(after.supersedes.task,before.id);
  assert.ok(after.policy.setupApproval);assert.equal(before.policy.setupApproval,undefined);assert.deepEqual(await readFile(join(before.directory,'baseline.json')),old);
  assert.equal(after.baselineHash,before.baselineHash);
});

test('a main session may ask a native question even during a checkout conflict; executable tools remain denied',async t=>{
  const {cwd}=await fixture(t);const c=host(cwd);c.controller.checkoutConflicts.set(c.controller.session(c.ctx),'checkpoint changed');
  assert.equal(await c.controller.tool_call({toolName:'ask',input:{}},c.ctx),undefined);
  assert.equal((await c.controller.tool_call({toolName:'bash',input:{}},c.ctx)).block,true);
});

test('the native tool resumes a selected campaign with its original baseline',async t=>{
  const f=await campaign(t,{single:true});
  await writeFile(join(f.cwd,'T1.md'),'# T1\nUpdated note.\n');
  assert.match((await f.verify('verify')).next,/final verification/i);
  const resumed=host(f.cwd,[...f.branch],'resumed-native-session');
  await resumed.prompt('Continue this campaign.');
  assert.match((await resumed.verify('verify')).next,/resume_campaign/);
  assert.match((await resumed.verify('resume_campaign')).next,/final verification/i);
  assert.match((await resumed.verify('resume_campaign')).next,/already selected/i);
  const current=await read(state(f.directory));
  assert.equal(current.selection.session,'resumed-native-session');
  assert.equal(current.baseline,f.current.baseline);
  assert.ok(current.results.T1.receipt);
});

test('reviewing a verifier change binds the native tool call to the current proposal',async t=>{
  const {ctx,cwd}=await fixture(t);const c=host(cwd);
  await c.prompt('Check this checkout');const task=await c.controller.taskFor(c.ctx);
  task.tools.core='old-core';const refusal=await c.controller.fullCheck(task,undefined,c.ctx);
  assert.equal(task.state,'AWAITING_APPROVAL');assert.equal(refusal.status,'NOT VERIFIED');
  // The current tool call accepts only the challenge bound to the latest inputs.
  task.tools={...task.tools,core:'older-core'};await save(join(task.directory,'task.json'),task);
  const native={...c.ctx,hasUI:true,ui:ctx.ui};
  native.ui.askDialog=()=>assert.fail('plugin must not open an approval dialog');
  const proposal=await reviewTools(c.controller,native,task,{approval:refusal.failures[0].requalification});
  assert.equal(proposal.status,'PROPOSAL');assert.equal(task.tools.core,'older-core');
  const result=await reviewTools(c.controller,native,task,{approval:proposal.challenge});
  assert.match(result.next,/Run fresh verification/);assert.notEqual(task.tools.core,'older-core');
  assert.equal(task.last.receipt,refusal.receipt);assert.equal(task.last.status,'NOT VERIFIED');
});

test('an ignored higher-priority makefile invalidates the granted host suite before execution',async t=>{
  const {ctx,cwd,leaf}=await fixture(t);
  await writeFile(join(cwd,'.gitignore'),'GNUmakefile\n');
  assert.equal((await grantSetup(ctx)).status,'AUTHORIZED');
  await writeFile(join(leaf,'GNUmakefile'),'test:\n\t@touch SUBSTITUTED\n');
  const observed=await projectPolicy(cwd,stateHome());assert.ok(observed.setupIssue);assert.ok(!observed.checks);
  await assert.rejects(readFile(join(leaf,'SUBSTITUTED')),{code:'ENOENT'});
});

test('native OMP ignores an unrelated turn with campaign history and lets the agent manage the next check', async t => {
  const f = await campaign(t, {single:true});
  await writeFile(join(f.cwd, 'T1.md'), '# T1\nUpdated note.\n');
  assert.match((await f.verify('verify')).next, /final verification/i);
  const branch = [...f.branch];
  const jobs = [];
  const native = connected({ctx:{...f.ctx, startAsyncJob(_label, run) {
    const abort = new AbortController();
    jobs.push({abort, result:run({signal:abort.signal, isShutdown:() => false})});
    return 'native-job-' + jobs.length;
  }, sessionManager:{
    getBranch:() => branch, getSessionId:() => 'native-tool-only',
  }}, branch}, {native:true});
  const before = await readFile(state(f.directory));

  assert.equal(await native.call('before_agent_start', {prompt:'How much disk space is free?'}), undefined);
  assert.equal(await native.call('tool_call', {toolName:'bash', input:{command:'df -h .'}}), undefined);
  assert.equal(await native.call('user_bash', {command:'df -h .'}), undefined);
  assert.equal(await native.call('session_stop'), undefined);
  const assistant = {role:'assistant', content:[]};
  assert.deepEqual(await native.call('context', {messages:[assistant,
    {role:'custom', customType:'deadlion.policy', content:'Old campaign instructions'},
  ]}), {messages:[assistant]});
  assert.deepEqual(await readFile(state(f.directory)), before);

  assert.match((await native.verify('resume_campaign')).next, /final verification/i);
  const toCancel = await native.verify('operation', {op:'start'});
  assert.equal(toCancel.job, 'native-job-1');
  jobs[0].abort.abort();
  assert.equal(JSON.parse(await jobs[0].result).state, 'CANCELLED');

  const started = await native.verify('operation', {op:'start'});
  assert.equal(started.job, 'native-job-2');
  const id = started.operation.id;
  assert.match(started.next, /delivers the collected verdict/);
  assert.equal(await native.call('tool_call', {toolName:'bash', input:{command:'df -h .'}}), undefined);
  assert.equal(await native.call('session_stop'), undefined);
  const report = JSON.parse(await jobs[1].result);
  assert.equal(report.operation, id);
  assert.equal(report.status, 'PASS');
  assert.equal((await read(state(f.directory))).status, 'COMPLETED');
  await native.call('session_shutdown');
});


test('a native autonomous final job delivers a negative receipt and recovery to the agent', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'dl-final-recovery-'));
  t.after(() => rm(temp,{recursive:true,force:true}));
  const fault = join(temp,'fault');
  const approved = {name:'note heading',type:'artifact',scope:['T1.md'],requirement:'Read the approved note.',
    argv:['python3','-I','-c',`from pathlib import Path; assert Path('T1.md').read_text().startswith('# T1'); assert not Path(${JSON.stringify(fault)}).exists(), 'fixture failure'`]};
  const f = await campaign(t,{single:true,policy:{checks:[approved]}});
  await writeFile(join(f.cwd,'T1.md'),'# T1\nUpdated note.\n');
  assert.match((await f.verify('verify')).next,/final verification/i);
  const branch = [...f.branch], jobs=[];
  const native = connected({ctx:{...f.ctx, startAsyncJob(_label,run) {
    jobs.push(run({signal:new AbortController().signal,isShutdown:()=>false}));
    return 'native-job';
  }, sessionManager:{getBranch:()=>branch,getSessionId:()=> 'native-recovery'}},branch},{native:true});
  assert.match((await native.verify('resume_campaign')).next,/final verification/i);
  await writeFile(fault,'simulate an implementation failure');
  const started=await native.verify('operation',{op:'start'});
  const report=JSON.parse(await jobs[0]);
  assert.equal(report.operation,started.operation.id);
  assert.equal(report.status,'FAIL',JSON.stringify(report));
  assert.equal(report.recovery.phase,'DEVELOPMENT');
  assert.match(report.next,/Continue the campaign now/);
  assert.ok(report.receipt);
  assert.equal((await read(state(f.directory))).status,'ACTIVE');
  assert.equal(await native.call('session_stop'),undefined);

  await rm(fault);
  await native.verify('operation',{op:'start'});
  assert.equal(JSON.parse(await jobs[1]).status,'PASS');
  assert.equal((await read(state(f.directory))).status,'COMPLETED');
  await native.call('session_shutdown');
});
