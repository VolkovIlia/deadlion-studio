import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import test from 'node:test';
import {automateCampaign} from '../plugins/deadlion/omp/campaign-automation.mjs';
import {classifyCampaign} from '../plugins/deadlion/omp/campaign-replay.mjs';
import {captureEntries,saveBundle} from '../plugins/deadlion/omp/candidate-bundle.mjs';
import {changes,openTask,persist,read,save,snapshot} from '../plugins/deadlion/omp/evidence.mjs';
import {verify} from '../plugins/deadlion/omp/gate.mjs';
import {recoveryDecision} from '../plugins/deadlion/omp/recovery.mjs';
import {adoptTechnicalPlan} from '../plugins/deadlion/omp/refactor-plan.mjs';
import {activateMilestone,activeRefactor,state} from '../plugins/deadlion/omp/refactor-state.mjs';
import {completeMilestone,createBoundMilestone,finalRefactorTask,startRefactor} from '../plugins/deadlion/omp/refactor.mjs';

const oracle='tests/test_module_boundary_gate_can_fail.py', checker='scripts/check-module-boundaries.py';
const budget='tests/module-shim-baseline.json', subject='src/modules/demo/work.py';
const command=`python -m pytest -n0 -q ${oracle} && bash scripts/gate.sh boundaries`;
const contracts=`python -m pytest -n0 -q tests/test_contract_data.py && bash scripts/gate.sh contracts`;
const stage=(id,scope,dep,verify=command)=>`### ${id}: Refine ${id}\nFiles: ${scope.join(', ')}\nChange: Refine ${id}\nTest: Enforce module budgets\nVerify: ${verify}\nDepends: ${dep}\n\n`;
const plan=child=>'Status: active\n\n'+stage('T41',[checker,budget,oracle],child?'T52':'—')+(child?stage('T52',[budget],'—'):'')+
  stage('T31',['left.txt','right.txt'],child?'T32':'—',contracts)+(child?stage('T32',['left.txt'],'—',contracts):'');
const limits=(max,total)=>JSON.stringify({_why:'module ceilings',modules:{demo:max},...(total!=null&&{total})});
const checkBody=`import json, sys\nfrom pathlib import Path\n\ndef forbidden(name):\n    return name == 'bad'\n\nif __name__ == '__main__':\n    assert sys.argv[1:] == ['--strict']\n    count = Path('${subject}').read_text().count('debt')\n    sys.exit(count > json.loads(Path('${budget}').read_text())['modules']['demo'])\n`;
const testBody=`import runpy\n\ndef test_forbidden():\n    assert runpy.run_path('${checker}')['forbidden']('bad')\n`;
const revisedTest=testBody+`\ndef test_also_forbidden():\n    assert runpy.run_path('${checker}')['forbidden']('also-bad')\n`;
const revisedCheck=checkBody.replace("name == 'bad'","name.endswith('bad')");

async function fixture(t){
  const home=await mkdtemp(join(tmpdir(),'dl-boundary-')),cwd=join(home,'project');
  const env={XDG_STATE_HOME:join(home,'state'),DL_ENGINEERING_POLICY:join(home,'policy.json')};
  const old=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
  t.after(async()=>{for(const [k,v] of Object.entries(old))if(v==null)delete process.env[k];else process.env[k]=v;await rm(home,{recursive:true,force:true});});
  const write=async(path,text)=>{await mkdir(dirname(join(cwd,path)),{recursive:true});await writeFile(join(cwd,path),text);};
  const runner=execFileSync('python3',['-c','import sys;print(sys.executable)'],{encoding:'utf8'}).trim();
  const checks=[{name:'independent',scope:['elsewhere'],type:'functional',argv:[runner,'-m','pytest','-q',oracle]}];
  await writeFile(env.DL_ENGINEERING_POLICY,JSON.stringify({isolatedCheckout:cwd,checks}));
  await write(oracle,testBody);await write(checker,checkBody);await write(budget,limits(3,7));await write(subject,'# debt\n');
  await write('.gitignore','__pycache__/\n.pytest_cache/\n');await write('left.txt','a');await write('right.txt','b');
  await write('tests/test_contract_data.py',`from pathlib import Path\n\ndef test_reader():\n    assert Path('left.txt').read_text().isalpha() and Path('right.txt').read_text().isalpha()\n`);
  await write('scripts/gate.sh',`set -eu\nif [ "$1" = contracts ]; then grep -F 'return name' ${checker}; exit; fi\n[ "$1" = boundaries ]\npython3 ${checker} --strict\n`);
  await write('plan.md',plan(false));
  const git=(...args)=>execFileSync('git',['-C',cwd,'-c','user.name=Fixture','-c','user.email=f@x',...args]);
  git('init','-q');git('add','.');git('commit','-qm','original boundary');
  const ctx={cwd,agent:{kind:'main'},sessionManager:{getSessionId:()=>'owner'}};
  await startRefactor(ctx,'plan.md',await openTask(ctx,'Improve module boundaries'));await automateCampaign(ctx,{delegate:true});
  const {directory,current}=await activeRefactor(cwd);
  const begin=async id=>{const task=await createBoundMilestone(ctx,'Implement '+id,id,true);await activateMilestone(ctx,task);return task;};
  return {cwd,ctx,directory,begin,write,classify:()=>classifyCampaign(ctx,{directory,campaign:current.id})};
}

async function split(f,ceiling,implementation=revisedCheck){
  const parent=await f.begin('T41'),base=await snapshot(f.cwd);
  await f.write(oracle,revisedTest);await f.write(checker,implementation);await f.write(budget,limits(ceiling));
  parent.last=await verify(parent,undefined,Infinity);assert.equal(parent.last.status,'NOT VERIFIED',JSON.stringify(parent.last.failures));
  parent.receipts.push(parent.last.receipt);recoveryDecision(parent,parent.last);await persist(parent);
  // Preserve the same authenticated mixed-attempt bundle as a released field checkout.
  const candidate=await snapshot(f.cwd),paths=changes(base,candidate),bundle=join(f.directory,'candidates',randomUUID());
  const {entries,blobs}=await captureEntries(f.cwd,candidate,paths);
  await saveBundle(bundle,{schema:1,milestone:'T41',task:parent.id,checkpoint:parent.baselineHash,base,candidate,paths,entries},blobs);
  const current=await read(state(f.directory));current.candidates={T41:[bundle]};await save(state(f.directory),current);
  await f.write(oracle,testBody);await f.write(checker,checkBody);await f.write(budget,limits(3,7));
  await adoptTechnicalPlan(parent,plan(true),'Separate budget data before changing executable oracles',f.ctx);
  return parent;
}

async function accepted(task){
  task.last=await verify(task,undefined,Infinity);assert.equal(task.last.status,'PASS',JSON.stringify(task.last.failures));
  task.receipts.push(task.last.receipt);await persist(task);await completeMilestone(task,task.last);
  return read(task.last.receipt);
}

test('owner inherits only the refused budget delta; original strict gate and parent regression remain mandatory',async t=>{
  const f=await fixture(t),prior=await split(f,2),preview=await automateCampaign(f.ctx,{});
  assert.equal(preview.status,'PROPOSAL',JSON.stringify(preview));assert.deepEqual(preview.prerequisites,[{child:'T32',parent:'T31'}]);
  await automateCampaign(f.ctx,{approval:preview.challenge});
  const first=await f.begin('T32');await f.write('left.txt','new');await accepted(first);
  const second=await f.begin('T31');await f.write('right.txt','updated');await accepted(second);
  const bytes=await readFile(prior.last.receipt);await writeFile(prior.last.receipt,'{}');
  assert.notEqual((await f.classify()).kind,'ready');await writeFile(prior.last.receipt,bytes);
  const ready=await f.classify();assert.deepEqual([ready.kind,ready.milestone],['ready','T52'],JSON.stringify(ready));
  const child=await f.begin('T52');
  for(const invalid of [limits(4),limits(1),limits(3,7)]){
    await f.write(budget,invalid);assert.notEqual((await verify(child,undefined,Infinity)).status,'PASS');
  }
  await f.write(budget,limits(2));await f.write(oracle,revisedTest);
  assert.notEqual((await verify(child,undefined,Infinity)).status,'PASS');await f.write(oracle,testBody);
  const receipt=await accepted(child),artifact=receipt.checks.find(c=>c.name==='plan: T52 Verify 2');
  assert.deepEqual(artifact.boundaryBudget.changedModules,[{module:'demo',before:3,after:2}]);
  assert.ok(receipt.checks.find(c=>c.name==='plan: T52 Verify 1').coverage.execution.passedNames.includes(oracle+'::test_forbidden'));
  const parent=await f.begin('T41');await f.write(oracle,revisedTest);await f.write(checker,revisedCheck);
  const resumed=await accepted(parent);assert.deepEqual(resumed.checks.find(c=>c.testRevision).testRevision.red.nodes,[oracle+'::test_also_forbidden']);
  const final=await verify(await finalRefactorTask(f.ctx),undefined,Infinity);
  assert.equal(final.status,'PASS',JSON.stringify(final.failures));
  const rows=(await read(final.receipt)).checks;
  const priorGate=rows.find(c=>c.name==='plan: T32 Verify 2');
  assert.match(priorGate.data.stdout,/return name == 'bad'/);assert.doesNotMatch(priorGate.data.stdout,/endswith/);
  for(const id of ['T41','T52']){
    const suite=rows.find(c=>c.name===`plan: ${id} Verify 1`), strict=rows.find(c=>c.name===`plan: ${id} Verify 2`);
    assert.equal(strict.boundaryBudget.originalGate,0);assert.equal(strict.boundaryBudget.after,artifact.boundaryBudget.after);
    assert.equal(suite.coverage.execution.passed,id==='T41'?2:1);
    if(id==='T41'){
      assert.deepEqual(suite.testRevision.red.nodes,[oracle+'::test_also_forbidden']);assert.equal(strict.boundaryBudget.candidateGate,0);
    }
  }
  await f.write(checker,checkBody);
  await assert.rejects(finalRefactorTask(f.ctx),/checkpoint/);
});

test('an edited checker passing the parent cannot certify an unmeetable projected budget',async t=>{
  const f=await fixture(t),weak=revisedCheck.replace('sys.exit(count >','sys.exit(False and count >');
  await split(f,0,weak);
  const ready=await f.classify();assert.deepEqual([ready.kind,ready.milestone],['ready','T52'],JSON.stringify(ready));
  const task=await f.begin('T52');await f.write(budget,limits(0));
  const report=await verify(task,undefined,Infinity), gate=await read(report.receipt);
  assert.notEqual(report.status,'PASS');
  const strict=gate.checks.find(c=>c.name==='plan: T52 Verify 2');
  assert.equal(strict.status,'FAIL');assert.equal(strict.boundaryBudget.originalGate,1);
  assert.deepEqual(strict.boundaryBudget.changedModules,[{module:'demo',before:3,after:0}]);
  assert.deepEqual((await read(state(f.directory))).results,{});
});
