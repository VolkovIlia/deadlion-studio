import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {host} from './campaign-replay-fixture.mjs';
import {reviewTools,setupAction} from '../plugins/deadlion/omp/agent-workflow.mjs';
import {projectPolicy} from '../plugins/deadlion/omp/setup.mjs';
import {save,stateHome} from '../plugins/deadlion/omp/evidence.mjs';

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
const accept=(row,extra)=>({kind:'submit',results:[{id:row.id,selectedOptions:[row.options[1].label],...extra}]});

test('only a real native answer grants new host permissions; existing component scope needs no question',async t=>{
  const {ctx,cwd,leaf}=await fixture(t), request={action:'approve_setup'};
  const discovery=await setupAction(ctx,{action:'setup'});assert.deepEqual(discovery.suites.map(s=>s.cwd),['.','projects/widget']);
  const policy=()=>projectPolicy(cwd,stateHome());
  for(const answer of [undefined,{kind:'chat'},'timeout']){
    ctx.ui.askDialog=async ([row])=>answer==='timeout'?accept(row,{timedOut:true}):answer;
    assert.equal((await setupAction(ctx,request)).status,'NOT VERIFIED');assert.deepEqual(await policy(),{});
  }
  ctx.ui.askDialog=async ([row])=>{assert.match(row.question,/make.*test.*projects\/widget/);return accept(row);};
  assert.equal((await setupAction(ctx,request)).status,'AUTHORIZED');
  assert.deepEqual((await policy()).checks.map(c=>c.scope),[['projects/widget']]);
  ctx.ui.askDialog=()=>assert.fail('already authorized');assert.equal((await setupAction(ctx,request)).status,'ALREADY AUTHORIZED');
  await assert.rejects(setupAction(ctx,{...request,components:'{"1":["."]}'}),/concrete/);
  await assert.rejects(setupAction(ctx,{...request,components:'{"2":["package.json"]}'}),/concrete/);
  await assert.rejects(readFile(join(leaf,'ran')),{code:'ENOENT'});
});

test('a stale native setup decision cannot approve edited commands',async t=>{
  const {ctx,cwd,leaf}=await fixture(t);
  ctx.ui.askDialog=async ([row])=>{await writeFile(join(leaf,'Makefile'),'test:\n\t@false\n');return accept(row);};
  await assert.rejects(setupAction(ctx,{action:'approve_setup'}),/changed during review/);
  assert.deepEqual(await projectPolicy(cwd,stateHome()),{});
});

test('new adopts existing setup at a blocked preflight, not edits or a fresh budget',async t=>{
  const {ctx,cwd,leaf}=await fixture(t);const client=host(cwd);await client.prompt('Implement the local plan');
  const refused=await client.verify('campaign',{path:'missing-plan.md'});assert.equal(refused.state,'WAITING');
  const before=await client.controller.taskFor(client.ctx), old=await readFile(join(before.directory,'baseline.json'));
  before.analysisMs=4500;ctx.ui.askDialog=async ([row])=>accept(row);await setupAction(ctx,{action:'approve_setup'});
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

test('reviewing a verifier change requires a fresh native answer, not a digest pasted by the model',async t=>{
  const {ctx,cwd}=await fixture(t);const c=host(cwd);
  await c.prompt('Check this checkout');const task=await c.controller.taskFor(c.ctx);
  task.tools.core='old-core';const refusal=await c.controller.fullCheck(task,undefined,c.ctx);
  assert.equal(task.state,'AWAITING_APPROVAL');assert.equal(refusal.status,'NOT VERIFIED');
  // The environment moved after the stored refusal; the native answer must
  // authorize the fresh observation, not replay the stale digest.
  task.tools={...task.tools,core:'older-core'};await save(join(task.directory,'task.json'),task);
  const native={...c.ctx,hasUI:true,ui:ctx.ui};
  native.ui.askDialog=async()=>undefined;
  assert.equal((await reviewTools(c.controller,native,task)).status,'NOT VERIFIED');assert.equal(task.tools.core,'older-core');
  native.ui.askDialog=async ([row])=>{assert.match(row.question,/Deadlion Core/);return accept(row);};
  const result=await reviewTools(c.controller,native,task);
  assert.match(result.next,/Run fresh verification/);assert.notEqual(task.tools.core,'older-core');
  assert.equal(task.last.receipt,refusal.receipt);assert.equal(task.last.status,'NOT VERIFIED');
});

test('an ignored higher-priority makefile invalidates the granted host suite before execution',async t=>{
  const {ctx,cwd,leaf}=await fixture(t);
  await writeFile(join(cwd,'.gitignore'),'GNUmakefile\n');
  ctx.ui.askDialog=async ([row])=>accept(row);
  assert.equal((await setupAction(ctx,{action:'approve_setup'})).status,'AUTHORIZED');
  await writeFile(join(leaf,'GNUmakefile'),'test:\n\t@touch SUBSTITUTED\n');
  const observed=await projectPolicy(cwd,stateHome());assert.ok(observed.setupIssue);assert.ok(!observed.checks);
  await assert.rejects(readFile(join(leaf,'SUBSTITUTED')),{code:'ENOENT'});
});
