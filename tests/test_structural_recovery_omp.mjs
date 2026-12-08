import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {openTask,read,save} from '../plugins/deadlion/omp/evidence.mjs';
import {verify} from '../plugins/deadlion/omp/gate.mjs';
import {ratchet,activeRefactor,bindMilestone,completeMilestone,finalRefactorTask,startRefactor} from '../plugins/deadlion/omp/refactor.mjs';
import {receiptFor} from '../plugins/deadlion/omp/gate-receipt.mjs';
import {authorizedSlocGrowth} from '../plugins/deadlion/omp/refactor-metrics.mjs';
import {activateMilestone} from '../plugins/deadlion/omp/refactor-state.mjs';

const code=n=>`module.exports = function legacy(value) {\n${'  value += 0;\n'.repeat(n)}  return value;\n};\n`;
const plan='Status: active\n\n### T5: Simplify legacy\nFiles: legacy.js\nChange: Preserve output\nTest: Preserve input value\nVerify: node --test validate.cjs\nDepends: —\n';
const check={name:'contract',type:'functional',argv:['node','--test','validate.cjs'],scope:['legacy.js']};
function missing(metrics){metrics.files['legacy.js'].issue='Lizard unavailable';metrics.files['legacy.js'].functions=[];metrics.lizard=false;delete metrics.lizardVersion;}
async function setup(t){
  const home=await mkdtemp(join(tmpdir(),'structural-recovery-')),cwd=join(home,'project');await mkdir(cwd);
  const env={XDG_STATE_HOME:join(home,'state'),DL_ENGINEERING_POLICY:join(home,'policy.json'),DL_MAX_FUNC:'3'};
  const old=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
  t.after(async()=>{for(const [k,v] of Object.entries(old))if(v===undefined)delete process.env[k];else process.env[k]=v;await rm(home,{recursive:true,force:true});});
  await writeFile(env.DL_ENGINEERING_POLICY,JSON.stringify({checks:[check]}));
  for(const [p,text] of [['plan.md',plan],['legacy.js',code(12)],['validate.cjs',"require('node:test')('identity',()=>require('node:assert/strict').equal(require('./legacy.js')(42),42));\n"]])await writeFile(join(cwd,p),text);
  const git=(...args)=>execFileSync('git',['-C',cwd,'-c','user.name=Fixture','-c','user.email=f@localhost',...args]);
  git('init','-q');git('add','.');git('commit','-qm','baseline');
  const ctx={cwd,sessionManager:{getSessionId:()=>'structural-session'}};
  await startRefactor(ctx,'plan.md',await openTask(ctx,'Implement plan'));
  const task=await openTask(ctx,'Implement T5');await bindMilestone(ctx,'T5',task);await activateMilestone(ctx,task);
  const {directory}=await activeRefactor(cwd),global=await read(join(directory,'global.json'));
  missing(global.structure);await save(join(directory,'global.json'),global);
  const file=join(task.directory,'structural-baseline.json'),record=await read(file);missing(record);await save(file,record);
  return {ctx,task,file,original:await readFile(file)};
}
const row=async result=>(await read(result.receipt)).checks.find(c=>c.name==='structural ratchet');

test('only a sole SLOC failure authorizes growth despite inconclusive rows',()=>{
  const digest='d'.repeat(64);
  const task={ratchetAuthorization:digest};
  const sloc={name:'. SLOC',status:'FAIL',baseline:100,value:108};
  assert.equal(authorizedSlocGrowth(task,[{name:'shell',status:'INCONCLUSIVE'},sloc],digest),true);
  assert.equal(authorizedSlocGrowth(task,[sloc,{name:'a.js',status:'FAIL'}],digest),false);
  assert.equal(authorizedSlocGrowth(task,[{name:'shell',status:'INCONCLUSIVE'},sloc],'e'.repeat(64)),false);
});

test('an unknown original function measurement is not zero debt or a passing comparison',()=>{
  const before={files:{'a.js':{issue:'Lizard unavailable',functions:[],lines:1}},projects:{},maxFunction:50,maxFile:500};
  const after={...before,files:{'a.js':{issue:null,lines:1,functions:[{name:'f',key:'f',lines:1}]}}};
  assert.ok(ratchet(before,after,['a.js']).some(v=>v.status==='INCONCLUSIVE'));
});

test('checkpoint function recovery preserves legacy allowances but rejects real growth',async t=>{
  const {ctx,task,file,original}=await setup(t);
  await writeFile(join(ctx.cwd,'legacy.js'),code(15));
  const rejected=await row(await verify(task,undefined,Infinity));
  assert.equal(rejected.status,'FAIL',JSON.stringify(rejected));
  assert.ok(rejected.data.violations.some(v=>v.baseline>3 && v.value>v.baseline));
  await writeFile(join(ctx.cwd,'legacy.js'),code(10));
  const disagree=JSON.parse(original);disagree.files['legacy.js'].fingerprint='0'.repeat(64);
  await save(file,disagree);
  const refused=await row(await verify(task,undefined,Infinity));
  assert.equal(refused.status,'INCONCLUSIVE');assert.match(refused.reason,/baseline record differs/);
  await writeFile(file,original);
  const result=await verify(task,undefined,Infinity); assert.equal(result.status,'PASS',JSON.stringify(result.failures));
  const baseline=await read(join(task.directory,'baseline.json'));
  const data=(await row(result)).data, recovered=data.recoveredBaseline;
  assert.ok(data.functions['legacy.js'].before.maxLines>data.functions['legacy.js'].after.maxLines);
  assert.equal(recovered.files['legacy.js'].sha256,baseline.files['legacy.js'][1][1]);
  assert.equal(recovered.files['legacy.js'].functions,1);
  assert.deepEqual(await readFile(file),original);
  await completeMilestone(task,result);
  const final=await verify(await finalRefactorTask(ctx),undefined,Infinity);
  assert.equal(final.status,'PASS',JSON.stringify(final.failures));
  assert.deepEqual((await row(final)).data.recoveredBaseline,recovered);
});

test('authorized structural growth is not a blocking failure',async t=>{
  const {task}=await setup(t);
  const source=task.baselineHash ?? 'source';
  const report=await receiptFor(task,[
    {name:'structural ratchet',status:'INCONCLUSIVE',reason:'authorized',data:{growthAuthorized:22}},
    {name:'plan: T5 Verify 1',status:'PASS',executed:true},
  ],[{path:'legacy.js'}],source,source,Date.now(),undefined,source,false);
  assert.equal(report.status,'PASS',JSON.stringify(report.failures));
  assert.deepEqual(report.failures,[]);
});

test('final relocation suspicion is scoped to accepted milestones, but byte-identical moves remain visible',()=>{
  const old='old.py', next='config.yml';
  const before={files:{[old]:{lines:1,functions:[],fingerprint:'source'}},projects:{},maxFile:500,maxFunction:50};
  const after={...before,files:{}};
  const tree={baseline:{files:{[old]:[null,[33188,'old-hash']]}},current:{files:{[next]:[null,[33188,'new-hash']]}},relocationScopes:[[old],[next]]};
  assert.equal(ratchet(before,after,[old,next],tree).length,0);
  assert.ok(ratchet(before,after,[old,next],{...tree,relocationScopes:[[old,next]]}).some(v=>v.name===next));
  tree.current.files[next][1][1]='old-hash';
  assert.ok(ratchet(before,after,[old,next],tree).some(v=>v.name===next));
});
