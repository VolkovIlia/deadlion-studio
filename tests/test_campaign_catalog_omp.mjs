import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFile,mkdir,mkdtemp,readFile,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import test from 'node:test';
import {digest,openTask,persist,read,save,snapshot} from '../plugins/deadlion/omp/evidence.mjs';
import {receiptFor} from '../plugins/deadlion/omp/gate-receipt.mjs';
import {verify} from '../plugins/deadlion/omp/gate.mjs';
import {startRefactor,bindMilestone,createBoundMilestone,completeMilestone,finalRefactorTask,activeRefactor} from '../plugins/deadlion/omp/refactor.mjs';
import {activateMilestone,deferMilestone,optional,reservation,state} from '../plugins/deadlion/omp/refactor-state.mjs';
import {campaignPreflight} from '../plugins/deadlion/omp/mission-preflight.mjs';
import {verifyConstraints} from '../plugins/deadlion/omp/refactor-constraints.mjs';
import {adoptTechnicalPlan} from '../plugins/deadlion/omp/refactor-plan.mjs';
import {recoveryDecision} from '../plugins/deadlion/omp/recovery.mjs';
import {baseCampaignPolicy,catalogForSteps,staleGrant} from '../plugins/deadlion/omp/campaign-check-catalog.mjs';
import {authorizeCampaignRun,classifyCampaign,retryDeferredMilestone} from '../plugins/deadlion/omp/campaign-replay.mjs';
import {host} from './campaign-replay-fixture.mjs';
import {packageInstallation,testPackages} from './python-probe-fixture.mjs';

const child={name:'engine behavior',type:'functional',cwd:'engine',scope:['engine/value.txt'],milestones:['T2'],
  argv:['python3','-m','pytest','-q','-k','not other','../tests/test_value.py']};
const script={name:'metadata',type:'artifact',scope:['acceptance.json'],milestones:['T3'],
  argv:['python3','scripts/proof.py'],requirement:'Record contains the verified payload'};
function step(id,path){return `### ${id}: Improve ${path}\nFiles: ${path}\nChange: Improve value\nTest: Must be accepted\nVerify: echo untrusted\nDepends: —\n\n`;}
async function fixture(t,policy={},extra='',plan) {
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
  await writeFile(join(cwd,'plan.md'),plan ?? 'Status: active\n\n'+step('T1','intro.md')+step('T2','engine/value.txt')+step('T3','acceptance.json')+extra);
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

async function interpreterFixture(t) {
  const previous = process.env.PATH;
  const root = await mkdtemp(join(tmpdir(),'catalog-pythons-'));
  const info = 'import json,lizard,os,site,sys; print(json.dumps([sys.executable,os.path.dirname(sys._base_executable),site.getsitepackages([sys.argv[1]])[0],os.path.dirname(lizard.__file__)]))';
  const [python,home,siteDir,installed] = JSON.parse(execFileSync('python3',['-c',info,root],{encoding:'utf8'}));
  const [,packages] = testPackages();
  packageInstallation(t, packages);
  t.after(async () => { process.env.PATH=previous; await rm(root,{recursive:true,force:true}); });
  // Copying a venv's binary alone drops its installed packages. Freeze the same
  // real Lizard for the historical baseline and the replacement's trial.
  await writeFile(join(root,'pyvenv.cfg'),`home = ${home}\ninclude-system-site-packages = true\n`);
  await mkdir(dirname(siteDir),{recursive:true});
  await symlink(installed,siteDir);
  const runner = join(root,'bin','python');
  await mkdir(dirname(runner));
  await copyFile(python,runner);
  for (const name of ['old','intermediate']) {
    await mkdir(join(root,name));
    await copyFile(python,join(root,name,'python3'));
  }
  const select = name => { process.env.PATH=(name ? join(root,name)+':' : '')+'/usr/bin:'+previous; };
  select('old');
  return {runner,select};
}

test('owning controller resumes a persisted Python-only refusal and executes the pinned milestone check', async t => {
  const {runner,select} = await interpreterFixture(t);
  const f = await fixture(t,{verificationInputs:['tests/test_value.py']});
  await grant(f,[{...child,argv:[runner,...child.argv.slice(1)]}]);
  await authorizeCampaignRun(f.ctx);
  const task = await createBoundMilestone(f.ctx,'Implement T2','T2',true);
  await activateMilestone(f.ctx,task);
  const session = f.ctx.sessionManager.getSessionId();
  const first = host(f.cwd,[],session);
  first.controller.rememberTask(task);
  await writeFile(join(f.cwd,'engine/value.txt'),'incorrect');
  select('intermediate'); // Another temporary interpreter is never an eligible replacement.
  const refused = await first.verify('verify');
  assert.equal(refused.state,'AWAITING_APPROVAL');
  await first.controller.session_shutdown({},first.ctx);
  const file = join(task.directory,'task.json'), before = await readFile(file,'utf8');
  const replay = host(f.cwd,first.branch,session);
  assert.match(await replay.prompt(),/AWAITING_APPROVAL/);
  assert.equal(await readFile(file,'utf8'),before);
  const loaded = await replay.controller.taskFor(replay.ctx);
  const stale = host(f.cwd,first.branch,session);
  assert.equal((await stale.controller.taskFor(stale.ctx,'',false,true)).state,'AWAITING_APPROVAL');
  select(null);
  const stranger = host(f.cwd,first.branch,'foreign-session');
  assert.equal((await stranger.verify('verify')).state,'WAITING');
  assert.equal(await readFile(file,'utf8'),before);
  assert.equal((await read(reservation(f.directory))).owner,null);
  const fresh = await replay.verify('verify'); // No Continue, operator approval, or new baseline.
  assert.notEqual(fresh.receipt,refused.receipt);
  const evidence = await read(fresh.receipt);
  assert.equal(evidence.task,task.id);
  assert.equal(evidence.baselineHash,task.baselineHash);
  const check = evidence.checks.find(c => c.name==='plan: '+child.name);
  assert.ok(check?.executed && check.status==='FAIL',JSON.stringify(evidence.checks));
  assert.match(check.data.stdout,/AssertionError/);
  assert.match(check.data.stdout,/incorrect/);
  assert.equal(await replay.controller.taskFor(replay.ctx),loaded);
  const saved = await read(file);
  assert.ok(saved.receipts.includes(refused.receipt) && saved.receipts.includes(fresh.receipt));
  assert.deepEqual((await read(state(f.directory))).results,{});
  await stale.controller.session_stop({},stale.ctx);
  assert.deepEqual(await read(file),saved,'a stale stop cannot restore its old wait or park the active owner');
  assert.equal((await read(reservation(f.directory))).owner.pid,process.pid);
});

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
  assert.match(before.action,/deadlion_verify action=plan_checks/);
  assert.doesNotMatch(before.action,/\/deadlion /);
  const check={...child,scope:['engine/queue.py'],milestones:['T4']};
  await grant(f,[check],{invariantSuites:[{milestones:['T4'],cwd:'.',argvPrefix:['python3','-m','pytest','-v'],testFiles:['tests/test_value.py']}]});
  const after=await proof(f,f.current,['T4']);
  assert.deepEqual(after.eligible,[]);
  assert.match(after.missing.join('\n'),/T4.*engine\/queue.py.*queue_occupancy/);
  assert.deepEqual(after.bindable,[{milestone:'T4',path:'engine/queue.py',obligation:'queue_occupancy'}]);
  assert.match(after.action,/bind_invariant.*milestone.*path.*obligation.*node.*reason/);
  assert.doesNotMatch(after.action,/\/deadlion new/);
});

test('mixed preflight gaps preserve selection and stop after one evidence search',async t=>{
  const {classifyCampaign}=await import('../plugins/deadlion/omp/campaign-replay.mjs');
  const {planningTurn}=await import('../plugins/deadlion/omp/campaign-planning-turn.mjs');
  const {planSource,revisePlan}=await import('../plugins/deadlion/omp/refactor-plan.mjs');
  const schema='docs/contracts/workflow.yaml',queue='engine/queue.py';
  const f=await fixture(t,{},step('T4',schema)+step('T37',queue));
  const suite={milestones:['T37'],cwd:'.',argvPrefix:['python3','-m','pytest','-v'],testFiles:['tests/test_value.py']};
  await grant(f,[child,{...child,name:'interface file',scope:[schema],milestones:['T4']},
    {...child,name:'queue file',scope:[queue],milestones:['T37']}],{invariantSuites:[suite]});
  const parent=step('T2','engine/value.txt');
  await writeFile(join(f.cwd,'plan.md'),f.current.text.replace(parent,parent.replace('Depends: —','Depends: T102, T116'))+
    step('T102','engine/value.txt')+step('T116','engine/value.txt'));
  const {planHash}=await planSource(f.cwd,'plan.md');
  await revisePlan(f,planHash+' prerequisites within original scope');
  const ready=await authorizeCampaignRun(f.ctx);
  assert.equal(ready.milestone,'T1');
  await accepted(f,await begin(f,'T1'),'intro.md','Documented behavior.');
  const ref={directory:f.directory,campaign:f.current.id};
  const waiting=await classifyCampaign(f.ctx,ref);
  assert.equal(waiting.kind,'waiting');
  assert.match(waiting.reason,/T4[^\n]*workflow\.yaml[^\n]*interface[^\n]*uncovered[^\n]*scripts/i);
  assert.match(waiting.reason,/T4[^\n]*plan: interface file[^\n]*file scope/i);
  assert.match(waiting.action,/T102, T116[^.]*not named[^.]*original grant/i);
  assert.match(waiting.action,/no .*eligible/i);
  assert.deepEqual(waiting.bindable,[{milestone:'T37',path:queue,obligation:'queue_occupancy'}]);
  for(const message of [waiting.action,(await planningTurn(f.ctx,waiting,{})).reason]){
    assert.match(message,/only if[^.]*independent[^.]*baseline[^.]*demonstrates[^.]*bind_invariant/i);
    assert.match(message,/if none[^.]*NOT VERIFIED/i);
  }
  assert.equal(await planningTurn(f.ctx,await classifyCampaign(f.ctx,ref),{}),undefined);
  const current=await read(state(f.directory));
  assert.deepEqual(Object.keys(current.results),['T1']);
  assert.equal(JSON.stringify(current.checkCatalog),JSON.stringify(f.current.checkCatalog));
  const ungranted=await proof(f,current,['T102','T116']);
  assert.deepEqual(ungranted.eligible,[]);
  assert.match(ungranted.action,/no .*eligible/i);
  assert.doesNotMatch(ungranted.action,/complete independently eligible|bind_invariant|run --plan-checks/i);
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
  assert.match(report.missing.join('\n'),/absent oracle.*(?:unavailable|differs)/);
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

const emptyReason='candidate: no selected pytest nodes', node='tests/test_value.py::test_value';
async function recordEmptyReport(f,legacy) {
  const {ctx,cwd,directory}=f,task=await createBoundMilestone(ctx,'Retry original change','T2',true);
  await activateMilestone(ctx,task);
  const pinned=task.policy.checks.find(c=>c.type==='invariant');
  await writeFile(join(cwd,'engine/value.txt'),'candidate');
  const source=digest(JSON.stringify(await snapshot(cwd)));
  const failure={name:'plan: '+pinned.name,status:'NOT VERIFIED',executed:true,reason:emptyReason,
    data:{code:0,stdout:'8 workers [1 item]\n. [100%]\n1 passed',stderr:'configuration warning'},
    coverage:{type:'functional',paths:pinned.scope,argv:pinned.argv,invariants:[node],obligations:pinned.obligations,
      execution:{source:'pytest phase report',passed:0,passedNames:[],incomplete:true}}};
  task.last=await receiptFor(task,[failure,{name:'structural ratchet',status:'FAIL',reason:'function grew'}],
    [{path:'engine/value.txt'}],source,source,Date.now(),undefined,source,true);
  task.receipts.push(task.last.receipt);await persist(task);
  await assert.rejects(deferMilestone(task,emptyReason,ctx),/preserved/);
  assert.equal(await readFile(join(cwd,'engine/value.txt'),'utf8'),'candidate');
  await writeFile(join(cwd,'engine/value.txt'),'initial');
  await deferMilestone(task,emptyReason,ctx);
  if(legacy){
    const c=await read(state(directory)), b=c.blockers.T2, path=join(directory,b.record), record=await read(path);
    record.inputs=b.inputs={[node]:null};await save(path,record);await save(state(directory),c);
  }
  return task;
}

async function retryFixture(t) {
  const f=await fixture(t);f.ctx.agent={kind:'main'};
  const {bindCatalogInvariant}=await import('../plugins/deadlion/omp/campaign-check-catalog.mjs');
  const suite={milestones:['T2'],cwd:'.',argvPrefix:['python3','-m','pytest','-v'],testFiles:['tests/test_value.py']};
  const note={name:'nonempty note',type:'artifact',scope:['intro.md'],milestones:['T1'],requirement:'The note has content',argv:['test','-s','intro.md']};
  await grant(f,[child,note],{invariantSuites:[suite]});
  await bindCatalogInvariant(f.current,{name:'T2 loss_resync',type:'invariant',scope:child.scope,cwd:'.',
    milestones:['T2'],invariants:[node],obligations:{loss_resync:node},argv:[...suite.argvPrefix,node]},await snapshot(f.cwd));
  await save(state(f.directory),f.current);await authorizeCampaignRun(f.ctx);
  const old=await recordEmptyReport(f,true), ref={directory:f.directory,campaign:f.current.id};
  const classify=ctx=>classifyCampaign(ctx??f.ctx,ref);
  assert.equal((await classify()).milestone,'T1');
  assert.equal((await read(state(f.directory))).milestones.T2,'DEFERRED');
  await assert.rejects(retryDeferredMilestone(f.ctx,ref,{milestone:'T2'}),/independent ready milestone: T1/);
  await accepted(f,await begin(f,'T1'),'intro.md','Independent accepted work.');
  return {...f,old,ref,classify};
}

test('owner handoff retries the original empty-report deferral once after independent work; never accepts its candidate',async t=>{
  const f=await retryFixture(t), path=state(f.directory), before=await read(path);
  const receipt=await readFile(f.old.last.receipt), bundle=join(before.candidates.T2[0],'manifest.json'), bytes=await readFile(bundle);
  const ready=await f.classify();
  assert.deepEqual([ready.kind,ready.milestone],['ready','T2'],JSON.stringify(ready));
  let current=await read(path);
  assert.equal(current.checkpoint,before.checkpoint);assert.deepEqual(current.results,before.results);
  assert.equal(await readFile(join(f.cwd,'engine/value.txt'),'utf8'),'initial');
  assert.equal(await optional(reservation(f.directory)),undefined);
  const fresh=await recordEmptyReport(f,false);assert.notEqual(fresh.id,f.old.id);
  assert.deepEqual((await read(path)).blockers.T2.inputs,{});
  const blocked=await f.classify();assert.notEqual(blocked.kind,'ready');
  assert.doesNotMatch(blocked.action,/\/deadlion refactor retry/);
  current=await read(path);assert.equal(current.milestones.T2,'DEFERRED');assert.deepEqual(current.results,before.results);
  assert.deepEqual(await readFile(f.old.last.receipt),receipt);assert.deepEqual(await readFile(bundle),bytes);
});

test('native deferred retry rejects stale receipts, changed reservations, budgets, blockers and checkout drift without mutating the queue',async t=>{
  const f=await retryFixture(t), path=state(f.directory), before=await read(path), id={milestone:'T2'};
  const retry=(ctx=f.ctx,ref=f.ref)=>retryDeferredMilestone(ctx,ref,id);
  await assert.rejects(retry({...f.ctx,agent:{kind:'sub'}}),/owning session/);
  await assert.rejects(retry({...f.ctx,sessionManager:{getSessionId:()=>'stranger'}}),/owning session/);
  await assert.rejects(retry(f.ctx,{...f.ref,revision:0}),/current owning session/);
  const lock=reservation(f.directory);
  await save(lock,{id:'T3',task:'other',session:'foreign'});
  await assert.rejects(retry(),/released checkout/);await rm(lock);
  const record=join(f.directory,before.blockers.T2.record);
  const cases=[
    [path,c=>{c.execution.deadline=1;}], [path,c=>{c.execution.analysisMs=0;}],
    [path,c=>{c.pendingRestore={};}], [path,c=>{c.reapplied={T2:{status:'PENDING'}};}],
    [path,c=>{c.checkCatalog.bindings=[];c.checkCatalog.bindingHash=digest('[]');}],
    [path,c=>{c.blockers.T2.inputs={'engine/value.txt':null};}],
    [record,r=>{r.reason='another attempt';}], [record,r=>{r.checkpoint=before.checkpoint;}],
    [f.old.last.receipt,g=>{g.status='PASS';}],
    [join(f.old.directory,'task.json'),task=>{task.last.receiptHash='stale';}],
    [join(f.old.directory,'task.json'),task=>{task.refactor.session='other';}],
    [join(f.old.directory,'task.json'),task=>{task.maxCorrections=task.corrections;}],
  ];
  for(const [file,change] of cases) {
    const value=await read(file),altered=structuredClone(value);change(altered);await save(file,altered);
    await assert.rejects(retry(),undefined,String(change));
    assert.notEqual((await f.classify()).kind,'ready',String(change));
    assert.equal((await read(path)).milestones.T2,'DEFERRED');await save(file,value);
  }
  await writeFile(join(f.cwd,'engine/value.txt'),'foreign edits');
  await assert.rejects(retry(),/differs from verified checkpoint/);
  assert.equal(await readFile(join(f.cwd,'engine/value.txt'),'utf8'),'foreign edits');
  await writeFile(join(f.cwd,'engine/value.txt'),'initial');
  assert.deepEqual(await read(path),before);
  const ready=await retry();assert.deepEqual([ready.kind,ready.milestone],['ready','T2']);
  assert.deepEqual((await read(path)).results,before.results);
  await assert.rejects(retry(),/not deferred/);
});

test('a revised declaration retires its stale grant and the pinned policy rebuilds it without a proposal',async t=>{
  const verify='python3 -m pytest tests/test_value.py::test_value';
  const planned=('Status: active\n\n'+step('T1','intro.md')+step('T2','engine/value.txt')+
    step('T3','acceptance.json')+step('T4','engine/queue.py')).replaceAll('Verify: echo untrusted','Verify: '+verify);
  const f=await fixture(t,{},step('T4','engine/queue.py'),planned);
  const check={...child,scope:['engine/queue.py'],milestones:['T4']};
  const grantBefore=await grant(f,[check]);
  const binding={...child,name:'named invariant',milestones:['T2']};
  f.current.checkCatalog.bindings=[binding];
  f.current.checkCatalog.bindingHash=digest(JSON.stringify([binding]));
  await save(state(f.directory),f.current);
  const revised=planned.replace(/### T4:[\s\S]*?Verify: [^\n]*/,m=>m.replace(/Verify: [^\n]*/,
    'Verify: python3 -m pytest tests/test_value.py::test_other'));
  await writeFile(join(f.cwd,'plan.md'),revised);
  const {planSource,revisePlan}=await import('../plugins/deadlion/omp/refactor-plan.mjs');
  const {automateCampaign}=await import('../plugins/deadlion/omp/campaign-automation.mjs');
  const {declaration}=await import('../plugins/deadlion/omp/catalog-prerequisites.mjs');
  await revisePlan(f,(await planSource(f.cwd,'plan.md')).planHash+' correct the T4 verification node');
  const retired=await read(state(f.directory));
  assert.equal(retired.checkCatalog,undefined);
  assert.equal(retired.grantRebase.previous,grantBefore.challenge);
  const rebuilt=await automateCampaign(f.ctx,{});
  assert.equal(rebuilt.status,'DELEGATED',JSON.stringify(rebuilt));
  const restored=await read(state(f.directory));
  assert.equal(restored.grantRebase,undefined);
  assert.equal(restored.grantRebaseResolved.previous,grantBefore.challenge);
  assert.equal(restored.checkCatalog.revision.declarations.T4,declaration(restored.steps.T4));
  assert.equal(restored.checkCatalog.revision.revision,restored.revision);
  assert.deepEqual(restored.checkCatalog.bindings,[binding]);
  assert.equal(restored.checkCatalog.bindingHash,digest(JSON.stringify([binding])));
});

test('a pytest milestone declared without a catalog check is stale',async t=>{
  const f=await fixture(t);
  await grant(f,[child]);
  const restored=await read(state(f.directory));
  restored.steps.T3.verify='python -m pytest -q tests/test_value.py';
  restored.checkCatalog.revision.declarations.T3='stale-declaration';
  assert.ok(staleGrant(restored), 'T3 was declared as pytest without a catalog check');
});

test('a stale campaign grant or catalog check never changes the base policy digest',()=>{
  const task={policy:{checks:[],campaignGrant:'stale',campaignBindings:'stale'}};
  assert.deepEqual(baseCampaignPolicy(task),{checks:[]});
  const catalogued={catalogRevision:'grant',policy:{checks:[{name:'x',campaignCatalog:true}],campaignGrant:'g',campaignBindings:'b'}};
  assert.deepEqual(baseCampaignPolicy(catalogued),{});
  const stale={policy:{checks:[{name:'stale T98 Verify 1',campaignCatalog:true,argv:['python3','-m','pytest']}]}};
  assert.deepEqual(baseCampaignPolicy(stale),{});
  assert.deepEqual(baseCampaignPolicy({catalogHadChecks:true,...stale}),{checks:[]});
});

test('a null artifact pin is re-pinned against the current checkpoint',async t=>{
  const f=await fixture(t);await grant(f,[child,script]);
  const index=f.current.checkCatalog.revision.catalog.findIndex(c=>c.name===script.name);
  assert.notEqual(index,-1);
  f.current.checkCatalog.revision.pins[index]=null;
  f.current.checkCatalog.challenge=digest(JSON.stringify(f.current.checkCatalog.revision));
  const {checks,missing}=await catalogForSteps(f.current,[f.current.steps.T3],await snapshot(f.cwd));
  assert.ok(checks.some(c=>c.name===script.name),JSON.stringify(missing));
  assert.deepEqual(missing,[]);
});


test('final invariant adds a checkpoint-pinned entry only to the final catalog projection', async t => {
  const f = await fixture(t, {}, '', 'Status: active\n\n' + step('T2', 'engine/value.txt'));
  const {bindCatalogInvariant} = await import('../plugins/deadlion/omp/campaign-check-catalog.mjs');
  const argvPrefix = ['python3', '-m', 'pytest', '-v'], file = 'tests/test_value.py', node = file + '::test_value';
  await grant(f, [child], {invariantSuites:[{milestones:['T2'],cwd:'.',argvPrefix,testFiles:[file]}]});
  const task = await begin(f, 'T2');
  await accepted(f,task,'engine/value.txt','correct');
  const current = await read(state(f.directory));
  const tree = await snapshot(f.cwd);
  const entry = {name:'final value invariant',type:'invariant',cwd:'.',scope:['engine/value.txt'],
    milestones:['T2'],argv:[...argvPrefix,node],invariants:[node],obligations:{loss_resync:node}};
  await assert.rejects(bindCatalogInvariant(current,entry,tree), /unfinished/);
  await bindCatalogInvariant(current,entry,tree,{final:true});
  const final = await catalogForSteps(current,Object.values(current.steps),tree,false,true);
  assert.equal(final.checks.at(-1).name,entry.name);
  assert.deepEqual(final.missing,[]);
  assert.ok(!(await catalogForSteps(current,Object.values(current.steps),tree)).checks.some(row=>row.name===entry.name));
  await writeFile(join(f.cwd,file),'def test_value(): pass\n');
  const edited = await snapshot(f.cwd);
  await assert.rejects(bindCatalogInvariant(current,entry,edited,{final:true}), /checkpoint/);
  assert.ok((await catalogForSteps(current,Object.values(current.steps),edited,false,true))
    .missing.some(row=>row.entry.name===entry.name));
});
