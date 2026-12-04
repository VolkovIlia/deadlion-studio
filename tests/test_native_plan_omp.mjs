import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EngineeringSession } from '../plugins/deadlion/omp/performance.mjs';
import { digest, save, snapshot } from '../plugins/deadlion/omp/evidence.mjs';

function host(cwd, branch = []) {
  const ctx = {cwd, agent:{kind:'main'}, sessionManager:{getSessionId:()=>cwd, getBranch:()=>branch}};
  const controller = new EngineeringSession({appendEntry:(customType,data) => branch.push({type:'custom',customType,data})});
  return {ctx, controller, branch};
}
const plan = {type:'mode_change',mode:'plan',id:'plan-entry'};
const approved = {type:'mode_change',mode:'none',data:{approvedPlanFilePath:'local://fixture-plan.md'}};
const taskEntry = (data) => ({type:'custom',id:'owned',customType:'deadlion.engineering.task',data});

test('only built-in mode or approved-mode journal can select native routing', async ()=>{
  const {ctx,controller,branch}=host('/native');
  branch.push({type:'message',message:{role:'user',content:'/plan approvedPlanFilePath'}});
  assert.equal(await controller.nativePlan(ctx),false);
  ctx.sessionModes={getState:()=>({plan:{status:'active'}})};
  assert.equal(await controller.nativePlan(ctx),true);
  delete ctx.sessionModes;
  branch.push(plan,{type:'mode_change',mode:'none'});
  assert.equal(await controller.nativePlan(ctx),false,'cancelled plan is not approval');
  branch.push(approved);
  assert.equal(await controller.session_stop({},ctx),undefined);
  branch.push(taskEntry({campaign:'owned'}));
  assert.equal(await controller.nativePlan(ctx,true),false);
});

test('an explicit engineering policy wins even without a recorded task', async t=>{
  const {ctx,controller}=host('/policy',[plan]);
  const old=process.env.DL_ENGINEERING_POLICY;
  process.env.DL_ENGINEERING_POLICY='/operator/policy.json';
  t.after(()=>{if (old === undefined) delete process.env.DL_ENGINEERING_POLICY; else process.env.DL_ENGINEERING_POLICY=old;});
  assert.equal(await controller.nativePlan(ctx,true),false);
});

test('active selection still fences edits and delegation during a native plan', async ()=>{
  const {ctx,controller}=host('/owned',[plan]);
  controller.campaigns.set(ctx.cwd,{text:'owned scope',decision:{kind:'waiting'}});
  const edit = await controller.tool_call({toolName:'write',input:{path:'unowned'}},ctx);
  assert.equal(edit.block,true);
  assert.equal((await controller.before_subagent_spawn({agent:'worker'},ctx)).block,true);
});

test('only unchanged preflight evidence can be parked; resumed edits do not fabricate a new verdict', async t=>{
  const dir=await mkdtemp(join(tmpdir(),'native-preflight-')), cwd=join(dir,'repo');
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await mkdir(cwd);
  const file=join(cwd,'app'), evidence=join(dir,'task.json');
  await writeFile(file,'original');
  const data={directory:dir,id:'task'};
  await save(evidence,{...data,root:cwd,cwd,executionVersion:1,policy:{},state:'WAITING',
    preflightBlocker:'no scoped check',baselineHash:digest(JSON.stringify(await snapshot(cwd))),receipts:[]});
  const original=await readFile(evidence);
  const {ctx,controller,branch}=host(cwd,[taskEntry(data),plan]);
  await writeFile(file,'unverified changes');
  assert.equal(await controller.nativePlan(ctx,true),false);
  await writeFile(file,'original');
  assert.equal(await controller.before_agent_start({prompt:'Inspect'},ctx),undefined);
  assert.equal(await controller.before_subagent_spawn({agent:'explore'},ctx),undefined);
  branch.push(approved);
  await writeFile(file,'native approved implementation');
  const resumed=host(cwd,branch);
  const chat={role:'user',content:'deadlion.policy'}, old={role:'custom',customType:'deadlion.waiting',content:'Start a campaign'};
  assert.deepEqual(await resumed.controller.context({messages:[old,chat]},resumed.ctx),{messages:[chat]});
  assert.equal(await resumed.controller.tool_call({toolName:'todo',input:{op:'view'}},resumed.ctx),undefined);
  assert.equal(await resumed.controller.session_stop({},resumed.ctx),undefined);
  assert.deepEqual(await readFile(evidence),original);
  branch.push({...plan,id:'another-plan'});
  assert.equal(await resumed.controller.nativePlan(resumed.ctx,true),false,'different plan cannot reuse the parked reference');
});
