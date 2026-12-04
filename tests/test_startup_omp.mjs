import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {captureStructure} from '../plugins/deadlion/omp/refactor-metrics.mjs';
import {EngineeringSession} from '../plugins/deadlion/omp/performance.mjs';

test('milestone structural baseline measures all project totals but only owned functions', async t => {
  const root = await mkdtemp(join(tmpdir(),'dl-scope-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(join(root,'src'));
  await writeFile(join(root,'src/a.py'),'def a():\n    return 1\n');
  await writeFile(join(root,'outside.py'),'def b():\n    return 2\n');
  execFileSync('git',['init','-q'],{cwd:root});
  execFileSync('git',['add','.'],{cwd:root});
  const all = await captureStructure({root,policy:{}});
  const scoped = await captureStructure({root,policy:{}},undefined,['src']);
  assert.deepEqual(scoped.projects,all.projects);
  assert.deepEqual(scoped.files,{'src/a.py':all.files['src/a.py']});
  assert.equal(scoped.files['src/a.py'].functions[0].name,'a');
});

function slowStart(t) {
  const session = new EngineeringSession({},10);
  const ctx = {cwd:'/startup-fixture',agent:{kind:'main',id:'startup-owner'},
    sessionManager:{getSessionId:()=>t.name,getBranch:()=>[]},abort:()=>assert.fail('must not abort the original input')};
  let resolve;
  const gate = new Promise(r=>{resolve=r;});
  const prompts=[];
  session.taskFor = async (_ctx,prompt,newRequest) => {
    assert.equal(newRequest,true,'a second selector must not run while preparing');
    prompts.push(prompt);
    await gate;
    return {preflightBlocker:'review pinned executable'};
  };
  return {session,ctx,resolve,prompts};
}

test('a slow startup admits the original input, fences tools and delegates, then continues with the actual decision', {timeout:2000}, async t=>{
  const {session,ctx,resolve,prompts}=slowStart(t);
  const prompt='Continue with the original attachment';
  const response=await session.before_agent_start({prompt},ctx);
  assert.match(response.message.content,/prepar/i);
  assert.equal((await session.tool_call({toolName:'edit',input:{}},ctx)).block,true);
  assert.equal((await session.before_subagent_spawn({agent:'build'},ctx)).block,true);
  const child={...ctx,agent:{kind:'sub',parentId:ctx.agent.id},sessionManager:{getSessionId:()=>t.name+' child'}};
  assert.equal((await new EngineeringSession({}).tool_call({toolName:'bash',input:{}},child)).block,true);
  const foreign=new EngineeringSession({});
  assert.match((await foreign.before_agent_start({prompt:'Competing start'},ctx)).message.content,/another controller/i);
  await assert.rejects(()=>foreign.collectStartup(ctx),/no .*preparation/i);
  await assert.rejects(()=>session.collectStartup({...ctx,cwd:'/other-checkout'}),/no .*preparation/i);
  await assert.rejects(()=>session.transition('retry',ctx),/prepar/i);
  assert.equal((await session.session_stop({},ctx)).decision,'block');
  resolve();
  const decision=await session.collectStartup(ctx);
  assert.match(decision,/review pinned executable/);
  assert.deepEqual(prompts,[prompt]);
  await assert.rejects(()=>session.collectStartup(ctx),/no .*preparation/i);
});

test('an aborted preparing turn cannot deliver a late success or wake', {timeout:2000}, async t=>{
  const {session,ctx,resolve}=slowStart(t);
  await session.before_agent_start({prompt:'Stop before selecting'},ctx);
  const stop=session.session_stop({last_assistant_message:{stopReason:'aborted'}},ctx);
  resolve();
  assert.equal(await stop,undefined);
  await assert.rejects(()=>session.collectStartup(ctx),/cancel|no .*preparation/i);
});

test('shutdown detaches a stuck selector and cannot publish its late policy', {timeout:1000}, async t=>{
  const {session,ctx,resolve}=slowStart(t);
  await session.before_agent_start({prompt:'Original prompt'},ctx);
  // taskFor normally caches its in-flight selector. Teardown must not
  // re-await that same uncooperative promise after cancelling the hook.
  session.tasks.set(session.session(ctx),new Promise(()=>{}));
  await session.session_shutdown({},ctx);
  await assert.rejects(()=>session.collectStartup(ctx),/no .*preparation/i);
  resolve();
  await new Promise(done=>setImmediate(done));
  assert.equal(session.tasks.has(session.session(ctx)),false);
  assert.equal(session.active.has(session.session(ctx)),false);
});
