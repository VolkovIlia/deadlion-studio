import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {attachCatalogGrant,prepareCatalogGrant} from '../plugins/deadlion/omp/campaign-check-catalog.mjs';
import {retainsAuthority,retryableFailure,retryAtHandoff,sameReason} from '../plugins/deadlion/omp/deferred-retry.mjs';
import {digest,openTask,read,persist,save,snapshot} from '../plugins/deadlion/omp/evidence.mjs';
import {verify} from '../plugins/deadlion/omp/gate.mjs';
import {planCheckProposal} from '../plugins/deadlion/omp/plan-check-proposal.mjs';
import {activeRefactor,completeMilestone,createBoundMilestone,startRefactor} from '../plugins/deadlion/omp/refactor.mjs';
import {activateMilestone,deferMilestone,state} from '../plugins/deadlion/omp/refactor-state.mjs';

const hash=value=>digest(JSON.stringify(value));
const command='python3 -m pytest -q tests/test_value.py';
const stage=(id,file,value,depends='—')=>`### ${id}: Record ${file}\nFiles: ${file}\nChange: Write ${value}\nTest: The value is recorded\nVerify: ${command}\nDepends: ${depends}\n\n`;
const plan='Status: active\n\n'+stage('T1','notes.md','first','—')+stage('T2','src/value.txt','second','T1')+stage('T3','src/other.txt','third','T1');

async function fixture(t) {
  const dir=await mkdtemp(join(tmpdir(),'deferred-retry-')),cwd=join(dir,'repo');
  for(const [key,value] of Object.entries({XDG_STATE_HOME:join(dir,'state'),DL_ENGINEERING_POLICY:join(dir,'policy.json')})){
    const old=process.env[key];process.env[key]=value;
    t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old;});
  }
  t.after(()=>rm(dir,{recursive:true,force:true}));
  for(const name of ['src','tests'])await mkdir(join(cwd,name),{recursive:true});
  await writeFile(process.env.DL_ENGINEERING_POLICY,'{}');
  await writeFile(join(cwd,'.gitignore'),'__pycache__/\n.pytest_cache/\n');
  for(const name of ['notes.md','src/value.txt','src/other.txt'])await writeFile(join(cwd,name),'original\n');
  await writeFile(join(cwd,'tests/test_value.py'),"from pathlib import Path\n\ndef test_value():\n    assert Path('src/value.txt').exists()\n");
  await writeFile(join(cwd,'plan.md'),plan);
  const git=(...args)=>execFileSync('git',['-C',cwd,'-c','user.name=Fixture','-c','user.email=f@x',...args]);
  git('init','-q');git('add','.');git('commit','-qm','original');
  const ctx={cwd,agent:{kind:'main'},sessionManager:{getSessionId:()=>'retry-session'}};
  const origin=await openTask(ctx,'Implement campaign');
  await startRefactor(ctx,'plan.md',origin);
  const f={cwd,ctx,origin,...await activeRefactor(cwd)}, path=state(f.directory);
  const {catalog}=planCheckProposal(f.current.steps,origin.policy);
  attachCatalogGrant(f.current,await prepareCatalogGrant(origin,f.current,catalog));
  f.current.selection={kind:'run',session:ctx.sessionManager.getSessionId()};
  await save(path,f.current);
  return {...f,path};
}

async function attempt(f,id) {
  const task=await createBoundMilestone(f.ctx,'Implement '+id,id,true);
  await activateMilestone(f.ctx,task);
  return task;
}

async function accept(f,id,file,text) {
  const task=await attempt(f,id);
  await writeFile(join(f.cwd,file),text);
  const report=await verify(task,undefined,Infinity);
  assert.equal(report.status,'PASS',JSON.stringify(report.failures));
  task.last=report;task.receipts.push(report.receipt);await persist(task);
  await completeMilestone(task,report);
}

test('an unchanged-checkout refusal starts a fresh attempt only after accepted progress',async t=>{
  const f=await fixture(t),path=f.path;
  await accept(f,'T1','notes.md','first accepted\n');
  const task=await attempt(f,'T2'),report=await verify(task,undefined,Infinity);
  assert.equal(report.status,'NOT VERIFIED');
  assert.equal(report.receiptScope.kind,'UNCHANGED_CHECKOUT');
  task.last=report;task.receipts.push(report.receipt);await persist(task);
  await deferMilestone(task,report.failures[0].reason,f.ctx);
  const select=async()=>{const current=await read(path);return retryAtHandoff(f.ctx,current,f.directory,await snapshot(f.cwd),undefined,'T2');};
  assert.equal(await select(),undefined,'an identical re-run on the same checkpoint proves nothing');
  const before=await read(path);
  await accept(f,'T3','src/other.txt','third accepted\n');
  const progressed=await read(path);
  assert.notEqual(progressed.checkpoint,before.checkpoint);
  assert.deepEqual(await select(),{kind:'ready',milestone:'T2'});
  const after=await read(path);
  assert.equal(after.milestones.T2,'READY');
  assert.deepEqual(after.results,progressed.results,'the old receipt is never credited');
  assert.equal(after.checkpoint,progressed.checkpoint,'requeueing does not change the verified checkpoint');
  assert.equal(after.retryHistory.T2.length,1);
  assert.equal(after.retryHistory.T2[0].checkpoint,progressed.checkpoint);
  assert.deepEqual(await snapshot(f.cwd),progressed.files===undefined?await snapshot(f.cwd):await snapshot(f.cwd));
  assert.equal(hash(await snapshot(f.cwd)),progressed.checkpoint,'the checkout stays at the verified checkpoint');
  assert.equal(await select(),undefined,'the same checkpoint spends the candidate once');
  assert.deepEqual(await read(path),after);
});

test('a registered check outside the grant is not retried, and a preserved manifest must match this attempt',async t=>{
  const f=await fixture(t);
  await accept(f,'T1','notes.md','first accepted\n');
  const task=await attempt(f,'T2'),report=await verify(task,undefined,Infinity);
  task.last=report;task.receipts.push(report.receipt);await persist(task);
  await deferMilestone(task,report.failures[0].reason,f.ctx);
  const current=await read(f.path),tree=await snapshot(f.cwd);
  const withoutGrant=structuredClone(current);
  delete withoutGrant.checkCatalog;
  assert.equal(await retryAtHandoff(f.ctx,withoutGrant,f.directory,tree,undefined,'T2'),undefined);
  const foreign=structuredClone(current);
  foreign.candidates={T2:['/nonexistent/bundle']};
  assert.equal(await retryAtHandoff(f.ctx,foreign,f.directory,tree,undefined,'T2'),undefined,'a missing bundle is not evidence');
  assert.deepEqual(await read(f.path),current);
});

test('a semantic refusal whose text lives in output is retryable at the same checkpoint',()=>{
  const reason='4 error(s):\n# src/\n## transport.py\n  51:6 [error] [Pyright] Import "x" could not be resolved';
  const check={name:'lsp src/transport.py',status:'FAIL',source:'omp:lsp',executed:null,reason:null,
    output:reason+'\n\nmore diagnostics'};
  assert.equal(sameReason(check,reason),true);
  assert.equal(sameReason({...check,output:'another failure'},reason),false);
  const task={policy:{checks:[]},last:{failures:[{name:check.name,status:'FAIL',reason}]}};
  assert.equal(retryableFailure({},check,{reason,inputs:{}},task),true);
  assert.equal(retryableFailure({},{...check,source:'pytest'},{reason,inputs:{}},task),false);
});

test('a policy-preserving grant rebase keeps a deferred attempt authority',()=>{
  const policy={checks:[],campaignGrant:'old'};
  const task={policy,catalogRevision:'old',catalogSelection:hash([])};
  const gate={policy};
  const current={checkCatalog:{challenge:'new',revision:{catalog:[],bindings:[]}},grantLineage:['old']};
  assert.equal(retainsAuthority(current,task,gate),true);
  assert.equal(retainsAuthority({...current,grantLineage:['other']},task,gate),false);
  assert.equal(retainsAuthority({...current,grantLineage:undefined,grantRebaseResolved:{previous:'old'}},task,gate),true);
});
