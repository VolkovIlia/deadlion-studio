import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import test from 'node:test';
import {connected} from './campaign-replay-fixture.mjs';
import {openTask,read,snapshot} from '../plugins/deadlion/omp/evidence.mjs';
import {verify} from '../plugins/deadlion/omp/gate.mjs';
import {activeRefactor,bindMilestone,completeMilestone,finalRefactorTask,startRefactor} from '../plugins/deadlion/omp/refactor.mjs';
import {activateMilestone,state} from '../plugins/deadlion/omp/refactor-state.mjs';
import {planSource,revisePlan} from '../plugins/deadlion/omp/refactor-plan.mjs';
import {campaignPreflight} from '../plugins/deadlion/omp/mission-preflight.mjs';

const schema='docs/contracts/workflow.yaml', oracle='tests/test_api.py', readStates=`import json\nfrom pathlib import Path\n\ndef states(): return json.loads(Path('${schema}').read_text())\n`;
const oldTests=readStates+'\ndef test_todo(): assert "todo" in states()\n';
const ui='ui/consumer.cjs';
const step=(id,files,argv,dep='—')=>`### ${id}: Update ${files[0]}\nFiles: ${files.join(', ')}\nChange: Update ${id} within scope\nTest: Assert behavior for ${id}\nVerify: ${argv}\nDepends: ${dep}\n\n`;
const engine='python3 -m pytest -q tests/test_engine.py';
const engineSuite='def test_answer():\n    from engine import answer\n    assert answer == 42\n';
const script='scripts/rule.sh', engineTest='tests/test_engine.py';
const planned=dep=>'Status: active\n\n'+step('T4',[schema,oracle],`python3 -m pytest -q ${oracle}`)+step('T2',['engine.py',script,engineTest],engine,dep)+step('T3',[ui],'npm --prefix ui test -- tests/consumer.test.cjs');

async function setup(t){
  const home=await mkdtemp(join(tmpdir(),'dl-review-')), cwd=join(home,'repo');
  const env={XDG_STATE_HOME:join(home,'state'),DL_ENGINEERING_POLICY:join(home,'policy.json')};
  const old=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
  old.NODE_TEST_CONTEXT=process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT; // The child npm test needs its own native reporter.
  t.after(async()=>{for(const [k,v] of Object.entries(old))if(v===undefined)delete process.env[k];else process.env[k]=v;await rm(home,{recursive:true,force:true});});
  const write=async(p,body)=>{await mkdir(dirname(join(cwd,p)),{recursive:true});await writeFile(join(cwd,p),body);};
  await writeFile(env.DL_ENGINEERING_POLICY,'{}');
  for(const [p,v] of Object.entries({'plan.md':planned('—'),'pyproject.toml':'',[schema]:'["todo"]\n',[oracle]:oldTests,
    'engine.py':'answer=42\n',[script]:'echo 41\n',[engineTest]:engineSuite,
    [ui]:"module.exports=['todo','done'];\n",'ui/package.json':'{"scripts":{"test":"node --test"}}',
    'ui/tests/consumer.test.cjs':`const test=require('node:test'), assert=require('node:assert/strict'), fs=require('node:fs');\ntest('all published states render',()=>{const known=require('../consumer.cjs');for(const s of JSON.parse(fs.readFileSync('../${schema}')))assert.ok(known.includes(s),s)});\n`,
    '.gitignore':'__pycache__/\n.pytest_cache/\n'}))await write(p,v);
  const git=(...argv)=>execFileSync('git',['-C',cwd,'-c','user.name=Fixture','-c','user.email=test@example.invalid',...argv]);
  git('init','-q');git('add','.');git('commit','-qm','frozen fixtures');
  const ctx={cwd,agent:{kind:'main'},sessionManager:{getSessionId:()=>'review-owner',getBranch:()=>[]}};
  const client=connected({ctx,branch:[]});await startRefactor(ctx,'plan.md',await openTask(ctx,'Implement registered steps'));
  assert.equal(JSON.parse(await client.command('refactor run --plan-checks')).status,'DELEGATED');
  const f=await activeRefactor(cwd);await write('plan.md',planned('T102')+step('T102',['engine.py'],engine));
  await revisePlan(f,(await planSource(cwd,'plan.md')).planHash+' narrow prerequisite');
  return {ctx,cwd,dir:f.directory,client,write};
}
async function begin(f,id){const t=await openTask(f.ctx,'Implement '+id);await bindMilestone(f.ctx,id,t);await activateMilestone(f.ctx,t);return t;}
async function accept(task){const r=await verify(task,undefined,Infinity);assert.equal(r.status,'PASS',JSON.stringify(r.failures));await completeMilestone(task,r);return read(r.receipt);}

test('only a reviewed digest can admit a child and both sides of one interface; fresh evidence wins',async t=>{
  const f=await setup(t),path=state(f.dir),before=await readFile(path),s=JSON.parse(before);
  const stages=[s.steps.T4,s.steps.T102], tree=await snapshot(f.cwd);
  assert.deepEqual((await campaignPreflight(s,f.dir,stages,tree)).eligible,[]);
  const args={milestone:'T4',path:schema,components:JSON.stringify({'.':'T4 Verify 1',ui:'T3 Verify 1'})};
  const p=await f.client.verify('plan_checks',args);assert.equal(p.status,'PROPOSAL');assert.deepEqual(p.prerequisites,[{child:'T102',parent:'T2'}]);
  assert.deepEqual(await readFile(path),before);assert.match(await f.client.command('refactor automate '+'0'.repeat(64)),/stale/);
  await f.write('engine.py','answer=0\n');assert.match(await f.client.command('refactor automate '+p.challenge),/checkpoint/);
  await f.write('engine.py','answer=42\n');assert.deepEqual(await readFile(path),before);
  const stranger=connected({ctx:{...f.ctx,sessionManager:{getSessionId:()=>'other-owner'}},branch:[]});
  assert.match(await stranger.command('refactor automate '+p.challenge),/owning OMP session/);
  const approved=JSON.parse(await f.client.command('refactor automate '+p.challenge));assert.equal(approved.status,'DELEGATED');
  const next=await read(path);assert.deepEqual(next.results,s.results);assert.equal(next.checkpoint,s.checkpoint);
  assert.deepEqual((await campaignPreflight(next,f.dir,stages,tree)).eligible.map(x=>x.id),['T4','T102']);
  const task=await begin(f,'T4');await f.write(oracle,oldTests+'\ndef test_done(): assert "done" in states()\n');
  await f.write(schema,'["todo","done","invalid"]\n');const bad=await verify(task,undefined,Infinity);assert.notEqual(bad.status,'PASS');
  assert.ok(bad.failures.some(c=>c.name.includes('T3 Verify 1')),JSON.stringify(bad.failures));
  await f.write(schema,'["todo","done"]\n');const receipt=await accept(task);
  assert.deepEqual(new Set(receipt.checks.flatMap(c=>c.coverage?.interfaceWitness?[c.coverage.interfaceWitness.component]:[])),new Set(['.','ui']));
  assert.deepEqual(receipt.checks.find(c=>c.name==='plan: T4 Verify 1').testRevision.red.nodes,[oracle+'::test_done']);
  for(const [id,file,body] of [['T102','engine.py','answer=6*7\n'],['T2',script,'echo 42\n'],['T3',ui,"module.exports=['done','todo'];\n"]]){
    const attempt=await begin(f,id);await f.write(file,body);
    if(id==='T2')await f.write(engineTest,engineSuite+'\ndef test_script_answer():\n    import subprocess\n    assert subprocess.check_output(["sh","scripts/rule.sh"]).strip() == b"42"\n');
    const e=await accept(attempt);
    if(id==='T2')assert.deepEqual(e.checks.find(c=>c.name==='plan: T2 Verify 1').testRevision.red.nodes,[engineTest+'::test_script_answer']);
    assert.ok(e.checks.some(c=>c.name==='plan: '+id+' Verify 1' && c.executed && c.status==='PASS'));
  }
  const final=await verify(await finalRefactorTask(f.ctx),undefined,Infinity);assert.equal(final.status,'PASS',JSON.stringify(final.failures));
  assert.equal((await read(final.receipt)).coverage.find(r=>r.path===schema).status,'VERIFIED');
});
