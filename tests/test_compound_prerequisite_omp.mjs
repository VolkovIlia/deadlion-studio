import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import test from 'node:test';
import {automateCampaign} from '../plugins/deadlion/omp/campaign-automation.mjs';
import {catalogForSteps,prerequisiteProposal} from '../plugins/deadlion/omp/campaign-check-catalog.mjs';
import {classifyCampaign} from '../plugins/deadlion/omp/campaign-replay.mjs';
import {digest,openTask,persist,read,save,snapshot} from '../plugins/deadlion/omp/evidence.mjs';
import {verify} from '../plugins/deadlion/omp/gate.mjs';
import {recoveryDecision} from '../plugins/deadlion/omp/recovery.mjs';
import {adoptTechnicalPlan} from '../plugins/deadlion/omp/refactor-plan.mjs';
import {activateMilestone,activeRefactor,deferMilestone,state} from '../plugins/deadlion/omp/refactor-state.mjs';
import {completeMilestone,createBoundMilestone,startRefactor} from '../plugins/deadlion/omp/refactor.mjs';

const files=['tests/contracts/test_codegen_input.py','tests/contracts/test_generated_models_are_imported.py','tests/test_codegen_format_step_is_not_optional.py'];
const [oracle,peer]=files, command=`python -m pytest -n0 -q ${files.join(' ')} && bash scripts/gate.sh contracts`;
const body='def test_value():\n    from model import value\n    assert value == 42\n';
const stage=(id,scope,verify,dep='—')=>`### ${id}: Update ${id}\nFiles: ${scope}\nChange: Implement ${id}\nTest: Contract ${id}\nVerify: ${verify}\nDepends: ${dep}\n\n`;
const plan=(child,verify)=>'Status: active\n\n'+(child?stage('T118',oracle,verify):'')+
  stage('T14',[oracle,'model.py','scripts/codegen.sh'].join(', '),verify,child?'T118':'—')+stage('T104','other.js','node --test tests/absent.test.js');

async function fixture(t,verifyText=command){
  const home=await mkdtemp(join(tmpdir(),'dl-contracts-')),cwd=join(home,'project');
  const env={XDG_STATE_HOME:join(home,'state'),DL_ENGINEERING_POLICY:join(home,'policy.json')};
  const old=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
  t.after(async()=>{for(const [k,v] of Object.entries(old))if(v===undefined)delete process.env[k];else process.env[k]=v;await rm(home,{recursive:true,force:true});});
  const write=async(p,text)=>{await mkdir(dirname(join(cwd,p)),{recursive:true});await writeFile(join(cwd,p),text);};
  const runner=execFileSync('python3',['-c','import sys;print(sys.executable)'],{encoding:'utf8'}).trim();
  await writeFile(env.DL_ENGINEERING_POLICY,JSON.stringify({isolatedCheckout:cwd,
    checks:[{name:'independent tests',scope:['unrelated'],type:'functional',argv:[runner,'-m','pytest','-q',peer]}]}));
  for(const p of files)await write(p,body);
  await write('model.py','value = 42\n');await write('other.js','module.exports=42;\n');
  await write('.gitignore','.venv/\nscripts/injected.py\n');
  await write('scripts/gate.sh','set -eu\n[ "$1" = contracts ]\n. scripts/gate-checks.sh\n');
  await write('scripts/codegen.sh',`printf '42\\n'\n`);
  await write('scripts/gate-checks.sh',`[ "$(bash scripts/codegen.sh)" = 42 ]\n`);await write('plan.md',plan(false,verifyText));
  const git=(...args)=>execFileSync('git',['-C',cwd,'-c','user.name=Fixture','-c','user.email=f@x',...args]);
  git('init','-q');git('add','.');git('commit','-qm','original oracle');
  const ctx={cwd,agent:{kind:'main'},sessionManager:{getSessionId:()=>'owner'}};
  await startRefactor(ctx,'plan.md',await openTask(ctx,'Improve model'));await automateCampaign(ctx,{delegate:true});
  const {current,directory}=await activeRefactor(cwd);
  // Legacy grants relied on the original invariant-suite executable identity.
  delete current.checkCatalog.revision.verifyRunners;
  current.checkCatalog.challenge=digest(JSON.stringify(current.checkCatalog.revision));await save(state(directory),current);
  const begin=async id=>{const task=await createBoundMilestone(ctx,'Implement '+id,id,true);await activateMilestone(ctx,task);return task;};
  return {cwd,ctx,directory,write,begin,ref:{directory,campaign:current.id}};
}

async function refused(task){
  task.last=await verify(task,undefined,Infinity);assert.notEqual(task.last.status,'PASS');task.receipts.push(task.last.receipt);
  recoveryDecision(task,task.last);await persist(task);return task.last;
}
async function technical(f,command){
  const author=await f.begin('T104');await refused(author);
  await adoptTechnicalPlan(author,plan(true,command),'Isolate the frozen test from production changes',f.ctx);
}

test('a registered sibling revision repairs a deferred test without reviving its parent or accepting evidence',async t=>{
  const f=await fixture(t),parent=await f.begin('T14');
  await f.write('model.py','value = 6*7\n');await f.write(oracle,body.replace('== 42','== 6*7'));
  const result=await refused(parent),reason=oracle+': revision must only add new test definitions';
  assert.ok(result.failures.some(c=>c.reason===reason),JSON.stringify(result.failures));
  await deferMilestone(parent,reason,f.ctx);await technical(f,command);
  const path=state(f.directory), before=await readFile(path),preview=await automateCampaign(f.ctx,{});
  assert.equal(preview.status,'PROPOSAL',JSON.stringify(preview));assert.deepEqual(preview.prerequisites,[{child:'T118',parent:'T14'}]);
  const checks=preview.checks;assert.equal(checks.length,2);assert.deepEqual(checks[0].argv.slice(1),['-m','pytest','-n0','-q',...files]);
  assert.deepEqual(checks[1].argv,['bash','scripts/gate.sh','contracts']);assert.equal(checks[1].requirement,'Contract T14');
  assert.deepEqual(checks[1].catalogInputs,['scripts/codegen.sh','scripts/gate-checks.sh','scripts/gate.sh']);assert.deepEqual(await readFile(path),before);
  const classify=()=>classifyCampaign(f.ctx,f.ref),refusal=parent.last.receipt,bytes=await readFile(refusal);
  await writeFile(refusal,'{}');assert.notEqual((await classify()).milestone,'T118');await writeFile(refusal,bytes);
  assert.deepEqual(await readFile(path),before);
  const ready=await classify();assert.equal(ready.kind,'ready');assert.equal(ready.milestone,'T118');
  const next=await read(path);assert.equal(next.milestones.T14,'DEFERRED');assert.deepEqual(next.results,{});
  assert.equal(next.checkCatalog.prerequisites.at(-1).context.origin.task,parent.id);
  await f.write('scripts/injected.py','raise RuntimeError("not part of the original verifier")\n');
  let unavailable=await catalogForSteps(next,[next.steps.T118],await snapshot(f.cwd),true);
  assert.deepEqual(unavailable.checks,[]);assert.match(unavailable.missing[0].reason,/Unpinned verifier input: scripts\/injected.py/);
  await rm(join(f.cwd,'scripts/injected.py'));
  await f.write('.venv/bin/python','candidate-controlled');
  unavailable=await catalogForSteps(next,[next.steps.T118],await snapshot(f.cwd),true);
  assert.deepEqual(unavailable.checks,[]);assert.match(unavailable.missing[0].reason,/Unapproved checkout interpreter/);
  await rm(join(f.cwd,'.venv'),{recursive:true});
  await f.write('scripts/gate-checks.sh','exit 0\n');
  const selection=await catalogForSteps(next,[next.steps.T118],await snapshot(f.cwd),true);
  assert.deepEqual(selection.checks,[]);assert.match(selection.missing[0].reason,/scripts\/ verifier subtree/);
});

test('an original but unsupported shell argument does not produce a partial proposal or a false already-delegated result',async t=>{
  const extra=command+' --extra',f=await fixture(t,extra);await technical(f,extra);
  const current=await read(state(f.directory));assert.deepEqual(prerequisiteProposal(current).rows,[]);
  const preview=await automateCampaign(f.ctx,{});assert.equal(preview.status,'NOT VERIFIED',JSON.stringify(preview));
  assert.match(preview.missing.join(' '),/T118/);assert.equal(preview.challenge,undefined);
  assert.deepEqual(await automateCampaign(f.ctx,{delegate:true}),preview);
});

async function accept(f,id,path,value){
  const task=await f.begin(id);await f.write(path,value);
  task.last=await verify(task,undefined,Infinity);assert.equal(task.last.status,'PASS',JSON.stringify(task.last.failures));
  task.receipts.push(task.last.receipt);await persist(task);await completeMilestone(task,task.last);
}

test('final projection accepts only the proved parent generator bytes and still rejects a changed shell oracle',async t=>{
  const native=command.replace(' -n0',''),f=await fixture(t,native);await technical(f,native);
  const p=await automateCampaign(f.ctx,{});assert.equal((await automateCampaign(f.ctx,{approval:p.challenge})).status,'DELEGATED');
  const old=process.env.BASH_ENV,hook=join(dirname(f.cwd),'injected-shell-hook');
  await writeFile(hook,'exit 93\n');process.env.BASH_ENV=hook;
  try {await accept(f,'T118',oracle,body.replace('== 42','== 6*7'));}
  finally {if(old===undefined)delete process.env.BASH_ENV;else process.env.BASH_ENV=old;}
  await accept(f,'T14','scripts/codegen.sh','echo 42\n');
  const c=await read(state(f.directory)),final=async()=>catalogForSteps(c,Object.values(c.steps),await snapshot(f.cwd),true);
  const selection=await final();assert.deepEqual(selection.missing,[]);
  assert.deepEqual(selection.checks.filter(c=>c.milestones[0]==='T118').map(c=>c.type),['functional','artifact']);
  await f.write('scripts/codegen.sh','echo changed\n');assert.match((await final()).missing[0].reason,/verifier subtree/);
  await f.write('scripts/codegen.sh','echo 42\n');await f.write('scripts/gate-checks.sh','exit 0\n');
  assert.match((await final()).missing[0].reason,/verifier subtree/);
});

async function splitFixture(t){
  const f=await fixture(t),root=await f.begin('T14'),classify=ctx=>classifyCampaign(ctx??f.ctx,f.ref);
  await f.write('model.py','value = 6*7\n');await f.write(oracle,body.replace('== 42','== 6*7'));
  await refused(root);await deferMilestone(root,oracle+': revision must only add new test definitions',f.ctx);
  await technical(f,command);assert.equal((await classify()).milestone,'T118');
  const parent=await f.begin('T118');await f.write(oracle,body.replace('== 42','== 43'));
  await refused(parent);await f.write(oracle,body);
  assert.ok(parent.last.failures.some(c=>c.failureKind==='TEST_ASSERTION'),JSON.stringify(parent.last.failures));
  const revised=plan(true,command).replace(stage('T118',oracle,command),stage('T122',oracle,command)+stage('T118',oracle,command,'T122'));
  await adoptTechnicalPlan(parent,revised,'Split the failing test cases before the remaining contract work',f.ctx);
  return {f,parent,classify};
}

test('an authenticated test-only split inherits both original checks and unlocks only fresh parent work',async t=>{
  const {f,parent,classify}=await splitFixture(t);
  const path=state(f.directory),before=await read(path);
  const preview=await automateCampaign(f.ctx,{});
  assert.equal(preview.status,'NOT VERIFIED');assert.match(preview.missing.join(' '),/T122:.*owning run.*T118/);
  assert.equal(preview.challenge,undefined);
  assert.equal((await classify({...f.ctx,sessionManager:{getSessionId:()=>'other'}})).kind,'waiting');
  const receipt=parent.last.receipt,bytes=await readFile(receipt);
  await writeFile(receipt,'{}');const bad=await classify();
  assert.notDeepEqual([bad.kind,bad.milestone],['ready','T122']);await writeFile(receipt,bytes);
  assert.deepEqual((await read(path)).checkCatalog,before.checkCatalog);
  const ready=await classify();assert.deepEqual([ready.kind,ready.milestone],['ready','T122'],JSON.stringify(ready));
  const c=await read(path),tree=await snapshot(f.cwd);
  assert.deepEqual(c.results,before.results);assert.equal(c.checkpoint,before.checkpoint);
  const selection=await catalogForSteps(c,[c.steps.T122,c.steps.T118],tree,true);
  assert.deepEqual(selection.missing,[]);
  for(const id of ['T118','T122']){
    const checks=selection.checks.filter(entry=>entry.milestones.includes(id));
    assert.deepEqual(checks.map(check=>check.argv),parent.policy.checks.filter(check=>check.campaignCatalog).map(check=>check.argv));
    assert.equal(checks[1].projectedScript,'T14');assert.equal(checks[1].requirement,'Contract T14');
  }
  for(const alter of [s=>s.T118.test+=' changed',s=>s.T118.depends=[],s=>s.T118.depends.push('T104'),s=>s.T122.depends.push('T118'),
    s=>s.T122.verify+=' && bash extra.sh',s=>s.T122.scope=['model.py'],s=>s.T122.checks.push('other')]){
    const changed=structuredClone(c);alter(changed.steps);changed.revision++;changed.planHash=digest(JSON.stringify(changed.steps));
    const invalid=await catalogForSteps(changed,[changed.steps.T122,changed.steps.T118],tree);
    assert.deepEqual(invalid.checks,[]);assert.equal(invalid.missing.length,2);
  }
  const partial=body.replace('test_value','test_partial_value');
  await accept(f,'T122',oracle,partial);
  const next=await classify();assert.deepEqual([next.kind,next.milestone],['ready','T118']);
  const resumed=await f.begin('T118');assert.equal(resumed.refactor.step.test,parent.refactor.step.test);
  assert.notEqual(resumed.id,parent.id);assert.equal((await read(path)).results.T118,undefined);
  await f.write(oracle,partial.replace('== 42','== 6*7'));
  const incomplete=await verify(resumed,undefined,Infinity);
  assert.ok(incomplete.failures.some(c=>c.status==='NOT VERIFIED' && c.reason.includes(oracle+'::test_value')),JSON.stringify(incomplete));
  await f.write(oracle,partial+'\n'+body);
  const full=await verify(resumed,undefined,Infinity);
  assert.equal(full.status,'PASS',JSON.stringify(full.failures));
  resumed.last=full;resumed.receipts.push(full.receipt);await persist(resumed);await completeMilestone(resumed,full);
  assert.equal((await classify()).milestone,'T14');
  await accept(f,'T14','scripts/codegen.sh','echo 42\n');
  await checkNestedFinal(f);
});

async function checkNestedFinal(f){
  const current=await read(state(f.directory));
  const select=async()=>catalogForSteps(current,[current.steps.T118,current.steps.T122],await snapshot(f.cwd),true);
  const final=await select();assert.deepEqual(final.missing,[]);assert.equal(final.checks.length,4);
  assert.deepEqual(final.checks.filter(c=>c.requiredPytestNode).map(c=>[c.name,c.requiredPytestNode]),
    [['T118 Verify 1',oracle+'::test_value']]);
  await f.write('scripts/gate-checks.sh','exit 0\n');
  const stale=await select();assert.deepEqual(stale.checks,[]);
  assert.equal(stale.missing.length,2);assert.ok(stale.missing.every(m=>m.reason.includes('scripts/ verifier subtree')));
}
