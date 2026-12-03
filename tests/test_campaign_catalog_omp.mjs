import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {openTask,read,save,snapshot} from '../plugins/deadlion/omp/evidence.mjs';
import {verify} from '../plugins/deadlion/omp/gate.mjs';
import {startRefactor,bindMilestone,createBoundMilestone,completeMilestone,finalRefactorTask,activeRefactor} from '../plugins/deadlion/omp/refactor.mjs';
import {activateMilestone,optional,reservation,state} from '../plugins/deadlion/omp/refactor-state.mjs';
import {campaignPreflight} from '../plugins/deadlion/omp/mission-preflight.mjs';
import {verifyConstraints} from '../plugins/deadlion/omp/refactor-constraints.mjs';
import {adoptTechnicalPlan} from '../plugins/deadlion/omp/refactor-plan.mjs';
import {recoveryDecision} from '../plugins/deadlion/omp/recovery.mjs';
import {catalogForSteps} from '../plugins/deadlion/omp/campaign-check-catalog.mjs';

const child={name:'engine behavior',type:'functional',cwd:'engine',scope:['engine/value.txt'],milestones:['T2'],
  argv:['python3','-m','pytest','-q','-k','not other','../tests/test_value.py']};
const script={name:'metadata',type:'artifact',scope:['acceptance.json'],milestones:['T3'],
  argv:['python3','scripts/proof.py'],requirement:'Record contains the verified payload'};
function step(id,path){return `### ${id}: Improve ${path}\nFiles: ${path}\nChange: Improve value\nTest: Must be accepted\nVerify: echo untrusted\nDepends: —\n\n`;}
async function fixture(t,policy={},extra='') {
  const home=await mkdtemp(join(tmpdir(),'catalog-')),cwd=join(home,'repo');
  const env={XDG_STATE_HOME:join(home,'state'),DL_ENGINEERING_POLICY:join(home,'policy.json')};
  const previous=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));
  Object.assign(process.env,env);
  t.after(async()=>{for(const [k,v] of Object.entries(previous))if(v===undefined)delete process.env[k];else process.env[k]=v; await rm(home,{recursive:true,force:true});});
  await Promise.all(['tests','engine','scripts'].map(dir=>mkdir(join(cwd,dir),{recursive:true})));
  await writeFile(env.DL_ENGINEERING_POLICY,JSON.stringify(policy));
  await writeFile(join(cwd,'engine/value.txt'),'initial');
  await writeFile(join(cwd,'scripts/proof.py'),"import json\nassert json.load(open('acceptance.json')).get('approved') is True\n");
  await writeFile(join(cwd,'scripts/Makefile'),"test:\n\tpython3 -m pytest ../tests/test_value.py::test_value\n");
  await writeFile(join(cwd,'.gitignore'),'__pycache__/\n.pytest_cache/\n');
  await writeFile(join(cwd,'tests/test_value.py'),"from pathlib import Path\n\ndef test_value():\n    assert (Path(__file__).parents[1] / 'engine/value.txt').read_text() == 'correct'\n\ndef test_other():\n    assert 1 == 2\n");
  if(extra)await writeFile(join(cwd,'engine/queue.py'),'queue.enqueue(item)\noccupancy = 1\n');
  await writeFile(join(cwd,'plan.md'),'Status: active\n\n'+step('T1','intro.md')+step('T2','engine/value.txt')+step('T3','acceptance.json')+extra);
  const git=(...args)=>execFileSync('git',['-C',cwd,'-c','user.name=Fixture','-c','user.email=f@x',...args]);
  git('init','-q');git('add','.');git('commit','-qm','original');
  const ctx={cwd,sessionManager:{getSessionId:()=>'catalog-session'}};
  const origin=await openTask(ctx,'Implement campaign');
  await startRefactor(ctx,'plan.md',origin);
  return {cwd,ctx,origin,...await activeRefactor(cwd)};
}
async function begin(f,id){const task=await openTask(f.ctx,'Implement '+id); await bindMilestone(f.ctx,id,task); await activateMilestone(f.ctx,task);return task;}
async function grant(f,checks,options){
  const {prepareCatalogGrant,attachCatalogGrant}=await import('../plugins/deadlion/omp/campaign-check-catalog.mjs');
  const g=await prepareCatalogGrant(f.origin,f.current,checks,options);
  attachCatalogGrant(f.current,g);
  await save(state(f.directory),f.current);
  return g;
}
const proof=async(f,current,ids)=>campaignPreflight(current,f.directory,ids.map(id=>current.steps[id]),await snapshot(f.cwd));
async function accepted(f,task,path,value){await writeFile(join(f.cwd,path),value);const report=await verify(task,undefined,Infinity);assert.equal(report.status,'PASS',JSON.stringify(report.failures));await completeMilestone(task,report);return read(report.receipt);}

test('a large registered plan accepts bounded growth without truncation or a new catalog grant',async t=>{
  const longStep=step('T5','intro.md').replace('Must be accepted','Preserve documented behavior. '.repeat(2500));
  const f=await fixture(t,{},longStep);
  const grantBefore=await grant(f,[child,script]);
  const task=await begin(f,'T2');
  const failure=await verify(task,undefined,Infinity);
  assert.notEqual(failure.status,'PASS');
  recoveryDecision(task,failure);
  const original=f.current.text, target=step('T2','engine/value.txt');
  const parent=target.replace('Depends: —','Depends: T4');
  const prerequisite=step('T4','engine/value.txt').replace('Improve value','Characterize current value');
  const revised=original.replace(target,parent)+prerequisite;
  const apply=text=>adoptTechnicalPlan(task,text,'Characterize before changing the engine',f.ctx);
  await assert.rejects(apply(revised.replace(step('T1','intro.md'),'')),/Existing milestones are required/);
  await assert.rejects(apply(revised.replace(parent,parent.replace('Must be accepted','Skip acceptance'))),/requirements/);
  await assert.rejects(apply(revised+'x'.repeat(64001-(revised.length-original.length))),/growth/);
  assert.equal(await readFile(join(f.cwd,'plan.md'),'utf8'),original);
  await apply(revised);
  const current=await read(state(f.directory));
  assert.equal(await readFile(join(f.cwd,'plan.md'),'utf8'),revised);
  assert.equal((await read(join(f.directory,'plans','2.json'))).text,revised);
  assert.deepEqual(current.steps.T2.depends,['T4']);
  assert.deepEqual(current.checkCatalog,grantBefore);
  const tree=await snapshot(f.cwd);
  for(const [id,names] of [['T2',[child.name]],['T3',[script.name]],['T4',[]]]){
    const selection=await catalogForSteps(current,[current.steps[id]],tree);
    assert.deepEqual(selection.missing,[]);
    assert.deepEqual(selection.checks.map(c=>c.name),names);
  }
  await writeFile(join(f.cwd,'scripts/proof.py'),'raise SystemExit(0)\n');
  const stale=await catalogForSteps(current,[current.steps.T3],await snapshot(f.cwd));
  assert.deepEqual(stale.checks,[]);
  assert.match(stale.missing[0].reason,/approved input changed/);
});

test('one approved catalog survives handoff and final without widening the original policy',async t=>{
  const f=await fixture(t,{checks:[{name:'intro',argv:['test','-s','intro.md'],scope:['intro.md']}]});
  assert.deepEqual((await proof(f,f.current,['T2','T3'])).eligible,[]);
  const first=await begin(f,'T1');
  await accepted(f,first,'intro.md',"import json\nassert json.load(open('acceptance.json'))['approved'] is True\n");
  f.current=await read(state(f.directory));const baseline=f.current.baseline,checkpoint=f.current.checkpoint,history=f.current.results.T1;
  const g=await grant(f,[child,{...script,argv:['python3','intro.md']}]);
  const restored=await read(state(f.directory));assert.equal(restored.checkCatalog.challenge,g.challenge);
  assert.equal(restored.baseline,baseline);assert.equal(restored.checkpoint,checkpoint);assert.deepEqual(restored.results.T1,history);
  assert.deepEqual((await proof(f,restored,['T2','T3'])).eligible.map(s=>s.id),['T2','T3']);
  const task=await begin(f,'T2');
  await writeFile(join(f.cwd,'engine/value.txt'),'incorrect');
  const failed=await read((await verify(task,undefined,Infinity)).receipt);
  assert.equal(failed.checks.find(c=>c.name==='plan: engine behavior')?.status,'FAIL',JSON.stringify(failed.checks));
  assert.ok(!failed.checks.some(c=>c.name==='plan: metadata'));
  const pass=await accepted(f,task,'engine/value.txt','correct');
  const check=pass.checks.find(c=>c.name==='plan: engine behavior');assert.equal(check.coverage.execution.passed,1);
  assert.ok(pass.checks.find(c=>c.name==='required constraints T2').requirements.includes(check.name));
  for(const bad of [{argv:['true']},{paths:['.']},{execution:{passed:0}}]){
    const rows=[{...check,coverage:{...check.coverage,...bad}}];verifyConstraints(f.current.steps.T2,task,['engine/value.txt'],rows);
    assert.equal(rows.at(-1).status,'NOT VERIFIED');
  }
  const third=await begin(f,'T3');
  const absent=await read((await verify(third,undefined,Infinity)).receipt);
  assert.match(JSON.stringify(absent.checks),/missing.*artifact|artifact.*unavailable/i);
  assert.ok(!absent.checks.some(c=>c.name==='plan: metadata'));
  await accepted(f,third,'acceptance.json','{"approved":true}');
  const final=await finalRefactorTask(f.ctx);const complete=await verify(final,undefined,Infinity);
  assert.equal(complete.status,'PASS',JSON.stringify(complete.failures));
  const checks=(await read(complete.receipt)).checks;
  assert.equal(checks.find(c=>c.name==='plan: engine behavior').coverage.execution.passed,1);
  assert.equal(checks.find(c=>c.name==='plan: metadata').coverage.execution.exitCode,0);
});

test('no implicit authority; changed script or out-of-scope grant never authorizes execution',async t=>{
  const f=await fixture(t);assert.deepEqual((await proof(f,f.current,['T2','T3'])).eligible,[]);
  await assert.rejects(grant(f,[{...child,scope:['unrelated']}]),/scope/);
  await assert.rejects(grant(f,[{...script,argv:['sh','-c','exit 0']}]),/script/);
  await grant(f,[child,script]);
  await writeFile(join(f.cwd,'scripts/proof.py'),'raise SystemExit(0)\n');
  const report=await proof(f,f.current,['T2','T3']);assert.deepEqual(report.eligible.map(s=>s.id),['T2']);assert.match(report.missing.join('\n'),/metadata.*changed/i);
  const tampered=structuredClone(f.current);tampered.checkCatalog.revision.catalog[0].argv=['true'];
  await assert.rejects(proof(f,tampered,['T2']),/grant|fingerprint/i);
});
test('cold handoff never substitutes a policy file or accepts modified or missing bytes',async t=>{
  const f=await fixture(t);
  await grant(f,[child]);
  const bind=()=>createBoundMilestone(f.ctx,'Implement T2','T2',false);
  const path=f.origin.policyFile, substitute=path+'.copy';
  await writeFile(substitute,'{}');
  process.env.DL_ENGINEERING_POLICY=substitute;
  await assert.rejects(bind,/policy file differs/i);
  delete process.env.DL_ENGINEERING_POLICY;
  await writeFile(path,'{ }\n');
  await assert.rejects(bind,/policy file changed/i);
  await rm(path);
  await assert.rejects(bind,{code:'ENOENT'});
  assert.ok(!await optional(reservation(f.directory)));
  assert.equal((await read(state(f.directory))).checkpoint,f.current.checkpoint);
});


test('delegation can bind a frozen named pytest invariant, never a different oracle or wider command',async t=>{
  const f=await fixture(t);
  const {bindCatalogInvariant}=await import('../plugins/deadlion/omp/campaign-check-catalog.mjs');
  const node='tests/test_value.py::test_value',argvPrefix=['python3','-m','pytest','-v'];
  const entry={name:'value invariant',type:'invariant',cwd:'.',scope:['engine/value.txt'],milestones:['T2'],
    argv:[...argvPrefix,node],invariants:[node],obligations:{loss_resync:node}};
  const tree=await snapshot(f.cwd);
  await assert.rejects(bindCatalogInvariant(f.current,entry,tree),/delegat|grant/);
  await grant(f,[child],{invariantSuites:[{milestones:['T2'],cwd:'.',argvPrefix,testFiles:['tests/test_value.py']}]});
  for(const bad of [{scope:['.']},{argv:['python3','-c','pass']},{milestones:['T1']},{obligations:{unapproved:node}}])
    await assert.rejects(bindCatalogInvariant(f.current,{...entry,...bad},tree));
  await bindCatalogInvariant(f.current,entry,tree);
  await save(state(f.directory),f.current);
  const task=await begin(f,'T2');
  const pass=await accepted(f,task,'engine/value.txt','correct');
  const evidence=pass.checks.find(c=>c.name==='plan: value invariant');
  assert.deepEqual(evidence.coverage.execution.passedNames,[node]);
  assert.deepEqual(evidence.coverage.obligations,{loss_resync:node});
  await writeFile(join(f.cwd,'tests/test_value.py'),'def test_value(): pass\n');
  assert.match((await proof(f,f.current,['T2'])).missing.join('\n'),/invariant.*changed/i);
});

test('preflight gives a scoped invariant binding action only after delegation',async t=>{
  const f=await fixture(t,{},step('T4','engine/queue.py'));
  const before=await proof(f,f.current,['T4']);
  assert.match(before.action,/refactor run --plan-checks/);
  const check={...child,scope:['engine/queue.py'],milestones:['T4']};
  await grant(f,[check],{invariantSuites:[{milestones:['T4'],cwd:'.',argvPrefix:['python3','-m','pytest','-v'],testFiles:['tests/test_value.py']}]});
  const after=await proof(f,f.current,['T4']);
  assert.deepEqual(after.eligible,[]);
  assert.match(after.missing.join('\n'),/T4.*engine\/queue.py.*queue_occupancy/);
  assert.deepEqual(after.bindable,[{milestone:'T4',path:'engine/queue.py',obligation:'queue_occupancy'}]);
  assert.match(after.action,/bind_invariant.*milestone.*path.*obligation.*node.*reason/);
  assert.doesNotMatch(after.action,/\/deadlion new/);
});

test('missing and dirty verifier programs leave their stage unverified without suppressing other stages',async t=>{
  const f=await fixture(t);
  await writeFile(join(f.cwd,'scripts/proof.py'),'pass\n');
  const missing={...script,name:'absent oracle',argv:['python3','future.py']};
  const g=await grant(f,[child,script,missing]);
  assert.deepEqual(g.revision.unavailable.map(c=>c.name),['metadata','absent oracle']);
  await writeFile(join(f.cwd,'future.py'),'pass\n');
  const report=await proof(f,f.current,['T2','T3']);
  assert.deepEqual(report.eligible.map(s=>s.id),['T2']);
  assert.match(report.missing.join('\n'),/absent oracle.*unavailable/);
});

test('a documentation milestone executes a bound check, not every ordinary read-only task',async t=>{
  const f=await fixture(t,{checks:[{name:'outside grant',type:'functional',scope:['engine'],argv:['false']}]});
  const note={name:'nonempty note',type:'artifact',scope:['intro.md'],milestones:['T1'],requirement:'The note has content',argv:['test','-s','intro.md']};
  await grant(f,[note]);
  const task=await openTask(f.ctx,'Fix documentation');
  await bindMilestone(f.ctx,'T1',task);await activateMilestone(f.ctx,task);
  const pass=await accepted(f,task,'intro.md','Documentation content.');
  assert.equal(pass.checks.find(c=>c.name==='plan: nonempty note').data.code,0);
  assert.ok(!pass.checks.some(c=>c.name==='plan: outside grant'));
  const ordinary=await openTask(f.ctx,'Fix documentation');
  await writeFile(join(f.cwd,'intro.md'),'A clearer explanation.');
  const report=await read((await verify(ordinary,undefined,Infinity)).receipt);
  assert.ok(!report.checks.some(c=>c.name==='plan: outside grant'));
});

test('a higher-priority makefile cannot replace a pinned native suite',async t=>{
  const f=await fixture(t);
  const check={...child,argv:['make','-C','scripts','test'],cwd:'.'};
  await grant(f,[check]);
  assert.deepEqual((await proof(f,f.current,['T2'])).eligible.map(s=>s.id),['T2']);
  await writeFile(join(f.cwd,'scripts/GNUmakefile'),"test:\n\t@echo '1 passed'\n");
  assert.deepEqual((await proof(f,f.current,['T2'])).eligible,[]);
});
