import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {attachCatalogGrant,attachPrerequisiteApproval,bindCatalogInvariant,catalogForSteps,prepareCatalogGrant,prerequisiteProposal} from '../plugins/deadlion/omp/campaign-check-catalog.mjs';
import {digest,openTask,read,save,snapshot} from '../plugins/deadlion/omp/evidence.mjs';
import {planCheckProposal} from '../plugins/deadlion/omp/plan-check-proposal.mjs';
import {activeRefactor,completeMilestone,createBoundMilestone,finalRefactorTask,startRefactor} from '../plugins/deadlion/omp/refactor.mjs';
import {planSource,revisePlan} from '../plugins/deadlion/omp/refactor-plan.mjs';
import {activateMilestone,state} from '../plugins/deadlion/omp/refactor-state.mjs';
import {campaignPreflight} from '../plugins/deadlion/omp/mission-preflight.mjs';
import {verify} from '../plugins/deadlion/omp/gate.mjs';

const hash=value=>digest(JSON.stringify(value));
const verifyText='make -C suite test && node --test tests/value.test.js';
function stage(id,scope,verify,depends='—') {
  return `### ${id}: Update ${scope}\nFiles: ${scope}\nChange: Improve value ${id}\nTest: Check the number\nVerify: ${verify}\nDepends: ${depends}\n\n`;
}
const plan=(children,command)=>'Status: active\n\n'+stage('T1','src',command,children.join(', ')||'—')+
  stage('T2','other',command)+children.map(id=>stage(id,'src/value.txt',command)).join('');
async function fixture(t,{command=verifyText,policy={},invariantSuites=[]}={}) {
  const dir=await mkdtemp(join(tmpdir(),'prerequisite-')), cwd=join(dir,'repo');
  const env={XDG_STATE_HOME:join(dir,'state'),DL_ENGINEERING_POLICY:join(dir,'policy.json')};
  for(const [key,value] of Object.entries(env)) {
    const old=process.env[key]; process.env[key]=value;
    t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old;});
  }
  t.after(()=>rm(dir,{recursive:true,force:true}));
  for(const path of ['src','suite','tests'])await mkdir(join(cwd,path),{recursive:true});
  await writeFile(env.DL_ENGINEERING_POLICY,JSON.stringify(policy));
  await writeFile(join(cwd,'src/value.txt'),'initial');
  await writeFile(join(cwd,'suite/Makefile'),'test:\n\tcd .. && node --test tests/value.test.js\n');
  await writeFile(join(cwd,'tests/value.test.js'),"const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');\ntest('value',()=>assert.equal(fs.readFileSync('src/value.txt','utf8').trim(),'correct'));\n");
  if(invariantSuites.length)await writeFile(join(cwd,'tests/test_value.py'),
    "from pathlib import Path\n\ndef test_value():\n    assert Path('src/value.txt').read_text() == 'correct'\n");
  await writeFile(join(cwd,'plan.md'),plan([],command));
  const git=(...args)=>execFileSync('git',['-C',cwd,'-c','user.name=Fixture','-c','user.email=f@x',...args]);
  git('init','-q');git('add','.');git('commit','-qm','original');
  const ctx={cwd,sessionManager:{getSessionId:()=>'prerequisite-session'}};
  const origin=await openTask(ctx,'Implement campaign');
  await startRefactor(ctx,'plan.md',origin);
  const f={cwd,ctx,origin,command,...await activeRefactor(cwd)};
  const {catalog}=planCheckProposal(f.current.steps,origin.policy);
  attachCatalogGrant(f.current,await prepareCatalogGrant(origin,f.current,catalog,{invariantSuites}));
  await save(state(f.directory),f.current);
  return f;
}
async function amend(f,ids) {
  await writeFile(join(f.cwd,'plan.md'),plan(ids,f.command));
  const {planHash}=await planSource(f.cwd,'plan.md');
  await revisePlan(f,planHash+' characterize value before implementing');
  f.current=await read(state(f.directory));
}
const selected=(f,ids,tree)=>catalogForSteps(f.current,ids.map(id=>f.current.steps[id]),tree);
function approve(current) {
  const p=prerequisiteProposal(current);
  attachPrerequisiteApproval(current,p,p.challenge);
  return p;
}

async function runStage(f,id,path,value,expectFailure=[]) {
  const task=await createBoundMilestone(f.ctx,'Implement '+id,id,false);
  await activateMilestone(f.ctx,task);
  if(expectFailure.length) {
    await writeFile(join(f.cwd,path),'wrong');
    const failed=await read((await verify(task,undefined,Infinity)).receipt);
    for(const c of expectFailure) {
      const evidence=failed.checks.find(x=>x.name==='plan: '+c.name);
      assert.equal(evidence?.data.code,c.argv[0]==='make' ? 2 : 1,JSON.stringify(evidence));
      assert.notEqual(evidence.status,'PASS');
      assert.match(evidence.data.stdout,/wrong.*!==.*correct/);
      assert.ok(evidence.executed);
    }
  }
  await writeFile(join(f.cwd,path),value);
  const passed=await verify(task,undefined,Infinity);
  assert.equal(passed.status,'PASS',JSON.stringify(passed.failures));
  await completeMilestone(task,passed);
}

test('exact copied checks need approval and fresh child evidence; later approvals preserve both parent and child identities',async t=>{
  const f=await fixture(t);await amend(f,['T3']);
  // Run the project's node --test as an independent invocation, not a nested
  // worker of this test harness (which suppresses its tests).
  const worker=process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  t.after(()=>{if(worker!==undefined)process.env.NODE_TEST_CONTEXT=worker;});
  const original=structuredClone(f.current.checkCatalog), tree=await snapshot(f.cwd);
  assert.deepEqual((await selected(f,['T3'],tree)).checks,[]);
  const parent=await selected(f,['T1'],tree), p=approve(f.current);
  assert.deepEqual(p.rows.map(r=>[r.child,r.parent,r.indices]),[['T3','T1',[0,1]]]);
  assert.deepEqual(f.current.checkCatalog.revision,original.revision);
  assert.deepEqual(f.current.results,{});
  const child=await selected(f,['T3'],tree);
  assert.deepEqual(child.missing,[]);
  assert.deepEqual(child.checks.map(c=>[c.argv,c.catalogInputs]),parent.checks.map(c=>[c.argv,c.catalogInputs]));
  assert.ok(child.checks.every(c=>c.scope.join()==='src/value.txt' && c.milestones.join()==='T3' && c.requireTestCount==='catalog'));
  assert.equal(new Set([...child.checks,...parent.checks].map(c=>c.name)).size,4);
  assert.deepEqual((await campaignPreflight(f.current,f.directory,[f.current.steps.T3],tree)).eligible,[f.current.steps.T3]);
  await save(state(f.directory),f.current);
  await runStage(f,'T3','src/value.txt','correct',child.checks);
  await runStage(f,'T2','other','Documented behavior.');
  const receipts=(await read(state(f.directory))).results;
  await amend(f,['T3','T4']);
  const second=approve(f.current);
  assert.deepEqual(second.rows.map(r=>r.child),['T4']);
  assert.deepEqual(f.current.results,receipts);
  assert.deepEqual(prerequisiteProposal(f.current).rows,[]);
  assert.deepEqual(await selected(f,['T1'],tree),parent);
  assert.deepEqual(await selected(f,['T3'],tree),child);
  const final=await selected(f,Object.keys(f.current.steps),tree);
  assert.equal(new Set(final.checks.map(c=>c.name)).size,8);
  assert.deepEqual(final.missing,[]);
  await save(state(f.directory),f.current);
  await runStage(f,'T4','src/value.txt','correct\n');
  await runStage(f,'T1','src/value.txt','correct \n');
  const comparison=await verify(await finalRefactorTask(f.ctx),undefined,Infinity);
  assert.equal(comparison.status,'PASS',JSON.stringify(comparison.failures));
  const report=await read(comparison.receipt);
  for(const {name} of final.checks)
    assert.ok(report.checks.some(c=>c.name==='plan: '+name && c.executed && c.coverage.execution.passed===1));
  await writeFile(join(f.cwd,'suite/GNUmakefile'),'test:\n\ttrue\n');
  const stale=await selected(f,['T3'],await snapshot(f.cwd));
  assert.match(stale.missing[0].reason,/approved input changed/);
  assert.ok(!stale.checks.some(c=>c.argv[0]==='make'));
});

test('an unrelated or partial grant cannot supply the parent group, and proposal/replay binds the registered state',async t=>{
  const f=await fixture(t);await amend(f,['T3']);
  const orig=f.current, before=JSON.stringify(orig), p=prerequisiteProposal(orig);
  assert.deepEqual(prerequisiteProposal(orig),p);
  assert.equal(JSON.stringify(orig),before);
  assert.deepEqual(prerequisiteProposal({...orig,checkCatalog:undefined}).rows,[]);
  function candidate(mutate) {
    const c=structuredClone(orig);mutate(c,c.checkCatalog.revision);
    c.checkCatalog.challenge=hash(c.checkCatalog.revision); // represent an independently granted base catalog
    c.planHash=hash(c.steps);
    return c;
  }
  for(const change of [c=>c.steps.T1.depends=[],c=>c.steps.T2.depends=['T3'],c=>c.steps.T1.title='Changed',
    c=>c.steps.T3.scope=['other'],c=>c.steps.T3.verify+=' ',c=>c.steps.T3.scope=['.'],
    (c,r)=>r.catalog[0].scope=['src/other'],(c,r)=>r.catalog[1].argv=['node','--test','tests/other.test.js'],
    (c,r)=>r.catalog[0].argv=['sh','suite/check.sh'],(c,r)=>r.catalog[1].type='invariant',
    (c,r)=>r.catalog[1].type='artifact',(c,r)=>r.pins[1]=null,(c,r)=>r.catalog.splice(0,1),
    (c,r)=>delete r.catalog[1].milestones,(c,r)=>r.catalog[1].cwd='src',
    (c,r)=>r.catalog[1].name=r.catalog[0].name,(c,r)=>r.catalog[2].name='T3 Verify 1'])
    assert.deepEqual(prerequisiteProposal(candidate(change)).rows,[]);
  for(const change of [c=>c.checkpoint='later',c=>c.revision++,c=>c.steps.T3.title='Changed',
    c=>c.path='elsewhere.md',c=>c.interfaceApprovalHash='later',c=>c.checkCatalog.bindingHash=hash([])])
    assert.throws(()=>attachPrerequisiteApproval(candidate(change),p,p.challenge));
  assert.throws(()=>attachPrerequisiteApproval(orig,{...p,rows:[]},p.challenge));
  assert.throws(()=>attachPrerequisiteApproval(orig,p,'stale'));
  approve(orig);assert.throws(()=>attachPrerequisiteApproval(orig,p,p.challenge));
  const tree=await snapshot(f.cwd);
  for(const change of [c=>c.steps.T1.depends=[],c=>c.steps.T3.scope=['src'],c=>c.steps.T1.title='Changed']) {
    const changed=candidate(change);
    changed.revision++; // an actual later registered plan, not a forged same-revision plan hash
    const selection=await catalogForSteps(changed,[changed.steps.T3],tree);
    assert.deepEqual(selection.checks,[]);assert.ok(selection.missing.length);
  }
  const bad=structuredClone(orig);bad.checkCatalog.prerequisites[0].rows[0].indices=[2,3];
  await assert.rejects(catalogForSteps(bad,[bad.steps.T3],tree),/approval|prerequisite|fingerprint/i);
});

test('legacy Python runner translation needs the same frozen parent interpreter, flag sequence and selector',async t=>{
  const runner=execFileSync('python3',['-c','import sys;print(sys.executable)'],{encoding:'utf8'}).trim();
  const file='tests/test_value.py', argv=[runner,'-m','pytest','-q',file+'::test_value'];
  const policy={checks:[{name:'other behavior',type:'functional',scope:['other'],argv}]};
  const invariantSuites=[{milestones:['T1'],cwd:'.',argvPrefix:[runner,'-m','pytest','-v'],testFiles:[file]}];
  const f=await fixture(t,{command:'python -m pytest -q '+file+'::test_value',policy,invariantSuites});
  await amend(f,['T3']);
  const revision=f.current.checkCatalog.revision;
  assert.deepEqual(revision.catalog.map(c=>c.name),['T1 Verify 1'],'policy-only T2 did not acquire a catalog entry');
  assert.deepEqual(prerequisiteProposal(f.current).rows.map(r=>r.child),['T3']);
  delete revision.verifyRunners; // format written before prerequisites existed
  f.current.checkCatalog.challenge=hash(revision);
  for(const corrupt of [r=>r.catalog[0].argv[0]='python3',r=>r.catalog[0].argv[3]='-v',
    r=>r.catalog[0].argv[4]=file,r=>r.invariantSuites[0].executable.identity[0]+='-different',
    r=>r.invariantSuites[0].scopes={T2:['other']},r=>r.invariantSuites=[]]) {
    const current=structuredClone(f.current);
    corrupt(current.checkCatalog.revision);
    current.checkCatalog.challenge=hash(current.checkCatalog.revision);
    assert.deepEqual(prerequisiteProposal(current).rows,[]);
  }
  const tree=await snapshot(f.cwd), node=file+'::test_value';
  const invariant={name:'original behavior',type:'invariant',scope:['src'],milestones:['T1'],
    argv:[runner,'-m','pytest','-v',node],invariants:[node],obligations:{loss_resync:node}};
  await bindCatalogInvariant(f.current,invariant,tree);
  const bindings=structuredClone(f.current.checkCatalog.bindings);
  approve(f.current);
  assert.deepEqual(f.current.checkCatalog.bindings,bindings);
  const group=await selected(f,['T3'],tree);
  assert.deepEqual(group.missing,[]);
  assert.deepEqual(group.checks.map(c=>c.argv),[argv]);
});
