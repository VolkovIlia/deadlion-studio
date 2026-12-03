import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir,mkdtemp,rm,writeFile,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {openTask,read,save} from '../plugins/deadlion/omp/evidence.mjs';
import {verify} from '../plugins/deadlion/omp/gate.mjs';
import {activeRefactor,startRefactor,bindMilestone,completeMilestone,finalRefactorTask} from '../plugins/deadlion/omp/refactor.mjs';
import {activateMilestone,state} from '../plugins/deadlion/omp/refactor-state.mjs';
import {attachCatalogGrant,prepareCatalogGrant} from '../plugins/deadlion/omp/campaign-check-catalog.mjs';

const spec='Status: active\n\n### T3: Preserve the final phase\nFiles: replies.py, tests/test_replies.py\nChange: Preserve terminal phases\nTest: Assert a completed transition cannot reopen\nVerify: python3 -m pytest -q tests/test_replies.py\nDepends: —\n';
const original='def transition(state, requested):\n    return requested\n';
const fixed='def transition(state, requested):\n    return state if state == "done" else requested\n';
const suite='from replies import transition\n\ndef test_open_transition():\n    assert transition("open", "done") == "done"\n';
const regression='\n\ndef test_final_transition():\n    assert transition("done", "open") == "done"\n';
async function setup(t){
  const temp=await mkdtemp(join(tmpdir(),'regression-proof-')),cwd=join(temp,'repo');
  const env={XDG_STATE_HOME:join(temp,'state'),DL_ENGINEERING_POLICY:join(temp,'policy.json')};
  const old=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));
  t.after(async()=>{for(const [k,v] of Object.entries(old))if(v===undefined)delete process.env[k];else process.env[k]=v;await rm(temp,{recursive:true,force:true});});
  Object.assign(process.env,env);await mkdir(join(cwd,'tests'),{recursive:true});
  await writeFile(env.DL_ENGINEERING_POLICY,'{}');
  await writeFile(join(cwd,'pytest.ini'),'[pytest]\naddopts = -q\n');
  for(const [name,text] of [['replies.py',original],['tests/test_replies.py',suite],['plan.md',spec],['.gitignore','__pycache__/\n.pytest_cache/\n']])await writeFile(join(cwd,name),text);
  const git=(...args)=>execFileSync('git',['-C',cwd,'-c','user.name=Fixture','-c','user.email=t@example.invalid',...args]);
  git('init','-q');git('add','.');git('commit','-qm','original');
  const ctx={cwd,sessionManager:{getSessionId:()=>'regression-session'}};
  const origin=await openTask(ctx,'Implement the campaign');await startRefactor(ctx,'plan.md',origin);
  const {directory,current}=await activeRefactor(cwd);
  const step={name:'T3 Verify 1',type:'functional',scope:current.steps.T3.scope,milestones:['T3'],cwd:'.',argv:['python3','-m','pytest','-q','tests/test_replies.py']};
  attachCatalogGrant(current,await prepareCatalogGrant(origin,current,[step]));await save(state(directory),current);
  const task=await openTask(ctx,'Implement T3');await bindMilestone(ctx,'T3',task);await activateMilestone(ctx,task);
  return {task,ctx,cwd};
}

test('a campaign qualifies an added regression without approving edits to its old oracle, including at final comparison',async t=>{
  const {task,ctx,cwd}=await setup(t); const path=join(cwd,'tests/test_replies.py');
  await writeFile(join(cwd,'replies.py'),fixed);
  await writeFile(path,suite.replace('== "done"','!= "open"')+regression);
  assert.notEqual((await verify(task,undefined,Infinity)).status,'PASS');
  await writeFile(path,suite+regression);
  const result=await verify(task,undefined,Infinity);
  assert.equal(result.status,'PASS',JSON.stringify(result.failures));
  const receipt=await read(result.receipt);
  const proof=receipt.checks.find(c=>c.name==='plan: T3 Verify 1');
  assert.equal(proof.coverage.execution.passed,2);
  assert.equal(proof.coverage.execution.source,'pytest phase report');
  assert.ok(proof.testRevision.files['tests/test_replies.py']);
  assert.equal(receipt.receiptScope.kind,'CHANGED_SCOPE');
  await completeMilestone(task,result);
  const final=await verify(await finalRefactorTask(ctx),undefined,Infinity);
  assert.equal(final.status,'PASS',JSON.stringify(final.failures));
  assert.equal((await read(final.receipt)).checks.find(c=>c.name===proof.name).coverage.execution.passed,2);
  assert.equal(await readFile(path,'utf8'),suite+regression);
});
