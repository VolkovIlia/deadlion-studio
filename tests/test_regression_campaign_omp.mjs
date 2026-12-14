import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {chmod,mkdir,mkdtemp,rm,symlink,writeFile,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {digest,openTask,read,save,snapshot} from '../plugins/deadlion/omp/evidence.mjs';
import {verify} from '../plugins/deadlion/omp/gate.mjs';
import {activeRefactor,startRefactor,bindMilestone,completeMilestone,finalRefactorTask} from '../plugins/deadlion/omp/refactor.mjs';
import {activateMilestone,state} from '../plugins/deadlion/omp/refactor-state.mjs';
import {attachCatalogGrant,prepareCatalogGrant} from '../plugins/deadlion/omp/campaign-check-catalog.mjs';
import {withPytestTrials} from '../plugins/deadlion/omp/pytest-workspace.mjs';
import {saveCheckpointBytes} from '../plugins/deadlion/omp/candidate-bundle.mjs';
import {campaignPytestCheck} from '../plugins/deadlion/omp/pytest-campaign.mjs';

const existing='tests/test_replies.py', added='tests/test_terminal.py';
const witness='tests/test_witness.py', unrelated='tests/test_unrelated.py';
const witnessSuite=`from pathlib import Path

def test_witness():
    assert not Path('${unrelated}').exists()
`;
const plan=target=>`Status: active\n\n### T3: Preserve the final phase\nFiles: replies.py, ${target}\nChange: Preserve terminal phases\nTest: Assert a completed transition cannot reopen\nVerify: python3 -m pytest -q ${target}\nDepends: —\n`;
const original='def transition(state, requested):\n    return requested\n';
const fixed='def transition(state, requested):\n    return state if state == "done" else requested\n';
const suite='from replies import transition\n\ndef test_open_transition():\n    assert transition("open", "done") == "done"\n';
const regression='\n\ndef test_final_transition():\n    assert transition("done", "open") == "done"\n';
const newModule='def test_final_transition():\n    from replies import transition\n    assert transition("done", "open") == "done"\n';
async function setup(t,target=existing,withWitness=false,withLater=false){
  const temp=await mkdtemp(join(tmpdir(),'regression-proof-')),cwd=join(temp,'repo');
  const env={XDG_STATE_HOME:join(temp,'state'),DL_ENGINEERING_POLICY:join(temp,'policy.json')};
  const old=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));
  t.after(async()=>{for(const [k,v] of Object.entries(old))if(v===undefined)delete process.env[k];else process.env[k]=v;await rm(temp,{recursive:true,force:true});});
  Object.assign(process.env,env);await mkdir(join(cwd,'tests'),{recursive:true});
  await writeFile(env.DL_ENGINEERING_POLICY,'{}');
  await writeFile(join(cwd,'pytest.ini'),'[pytest]\naddopts = -q\n');
  const witnessNode=witness+'::test_witness';
  const prerequisite=`\n### T20: Establish the independent witness\nFiles: ${witness}\nChange: Add witness\nTest: Check the private test workspace\nVerify: python3 -m pytest -q ${witnessNode}\nDepends: —\n`;
  let planText=withWitness ? plan(target)
    .replace('Depends: —', 'Depends: T20')
    .replace(`-q ${target}`,`-q ${target} ${witnessNode}`)+prerequisite : plan(target);
  if(withLater)planText+=`\n### T4: Extend accepted oracle\nFiles: ${target}\nChange: Add another test\nTest: Preserve all accepted regressions\nVerify: python3 -m pytest -q ${target}\nDepends: T3\n`;
  for(const [name,text] of [['replies.py',original],[existing,suite],['plan.md',planText],['.gitignore','__pycache__/\n.pytest_cache/\n']])await writeFile(join(cwd,name),text);
  const git=(...args)=>execFileSync('git',['-C',cwd,'-c','user.name=Fixture','-c','user.email=t@example.invalid',...args]);
  git('init','-q');git('add','.');git('commit','-qm','original');
  if(withWitness)await writeFile(join(cwd,unrelated),'raise AssertionError("unapproved test module")\n');
  const ctx={cwd,sessionManager:{getSessionId:()=>'regression-session'}};
  const origin=await openTask(ctx,'Implement the campaign');await startRefactor(ctx,'plan.md',origin);
  const {directory,current}=await activeRefactor(cwd);
  const step={name:'T3 Verify 1',type:'functional',scope:current.steps.T3.scope,milestones:['T3'],cwd:'.',argv:['python3','-m','pytest','-q',target]};
  if(withWitness)step.argv.push(witnessNode);
  const steps=[step];
  if(withLater)steps.push({...step,name:'T4 Verify 1',milestones:['T4'],scope:[target]});
  if(withWitness)steps.unshift({name:'T20 Verify 1',type:'functional',scope:[witness],milestones:['T20'],
    cwd:'.',argv:['python3','-m','pytest','-q',witnessNode]});
  attachCatalogGrant(current,await prepareCatalogGrant(origin,current,steps));await save(state(directory),current);
  if(withWitness){
    const first=await openTask(ctx,'Implement T20');await bindMilestone(ctx,'T20',first);await activateMilestone(ctx,first);
    await writeFile(join(cwd,witness),witnessSuite);
    const result=await verify(first,undefined,Infinity);
    assert.equal(result.status,'PASS',JSON.stringify(result.failures));
    assert.equal(result.receiptScope.kind,'CHANGED_SCOPE');
    await completeMilestone(first,result);
  }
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

test('a new-only approved module must turn a checkpoint assertion red and replay it green at final comparison',async t=>{
  const {task,ctx,cwd}=await setup(t,added), path=join(cwd,added);
  await writeFile(join(cwd,'replies.py'),fixed);
  await writeFile(path,newModule.replace('("done", "open")','("open", "done")'));
  assert.notEqual((await verify(task,undefined,Infinity)).status,'PASS','Passing on the checkpoint is not a regression');
  await writeFile(path,newModule);
  const node=added+'::test_final_transition';
  const check=async result=>{
    assert.equal(result.status,'PASS',JSON.stringify(result.failures));
    const {checks}=await read(result.receipt);
    const proof=checks.find(c=>c.name==='plan: T3 Verify 1');
    assert.deepEqual(proof.testRevision.red.nodes,[node]);
    assert.deepEqual(proof.testRevision.green.nodes,[node]);
    assert.deepEqual(proof.coverage.execution.passedNames,[node]);
  };
  const milestone=await verify(task,undefined,Infinity);
  await check(milestone);
  await completeMilestone(task,milestone);
  const blob=join(task.directory,'checkpoint-bytes','blobs',digest(original));
  await writeFile(blob,fixed);
  const refused=await verify(await finalRefactorTask(ctx),undefined,Infinity);
  assert.match(refused.failures.find(c=>c.name==='plan: T3 Verify 1')?.reason??'',/checkpoint bytes unavailable/i);
  await writeFile(blob,original);
  await check(await verify(await finalRefactorTask(ctx),undefined,Infinity));
  assert.equal(await readFile(path,'utf8'),newModule);
});

test('trial substitutions of a new module delete and recreate only the private copy',async t=>{
  const {task,cwd}=await setup(t,added), path=join(cwd,added);
  await writeFile(join(cwd,'replies.py'),fixed);
  await writeFile(path,newModule);
  const current=await snapshot(cwd);
  const spec={task,python:task.tools.approvedCommands.find(c=>c.command==='python3').path,
    options:()=>({cwd}),current,directory:task.directory,checkpoint:task.baselineHash,
    tests:[added],newTests:[added],production:['replies.py']};
  await withPytestTrials(spec,async({before,after,run})=>{
    assert.equal(before.get(added),null);
    assert.equal(after.get(added).toString(),newModule);
    const absent=await run('original-tests',[added]);
    assert.equal(absent.code,4,absent.stderr);
    assert.match(absent.stderr,/file or directory not found/);
    assert.equal(await readFile(path,'utf8'),newModule);
    const restored=await run('candidate',[added]);
    assert.equal(restored.code,0,restored.stderr);
    assert.equal(restored.pytestReport.items[added+'::test_final_transition'].phases.call,'passed');
  });

  const reject=(changes,reason=/requires frozen regular files/)=>
    assert.rejects(withPytestTrials({...spec,...changes},()=>true),reason);
  await reject({newTests:undefined});
  await reject({newTests:[]});
  await reject({newTests:added});
  await reject({tests:[],production:[added,'replies.py']});
  // The checkpoint knows this tracked path, but its blob was outside the captured scope.
  await reject({tests:[existing],newTests:[existing]});
  await chmod(path,0o4644);
  await reject({current:await snapshot(cwd)},/regular candidate file/);
  await rm(path);
  await reject({current:await snapshot(cwd)},/regular candidate file/);
  await symlink('test_replies.py',path);
  await reject({current:await snapshot(cwd)},/regular candidate file/);

  // A tracked deletion is an entry with missing worktree bytes, not a new-module authorization.
  await rm(join(cwd,existing));
  const deleted=await snapshot(cwd), directory=join(task.directory,'deleted-input');
  await saveCheckpointBytes(directory,cwd,deleted,[existing]);
  await writeFile(join(cwd,existing),suite);
  await reject({directory,checkpoint:digest(JSON.stringify(deleted)),current:await snapshot(cwd),
    tests:[existing],newTests:[existing],production:[]});
});

test('a production file created by the milestone is absent in the baseline trial',async t=>{
  const {task,cwd}=await setup(t,added), helper='helper.py', path=join(cwd,helper);
  await writeFile(join(cwd,'replies.py'),fixed);
  await writeFile(join(cwd,added),newModule);
  await writeFile(path,'VALUE = 1\n');
  const current=await snapshot(cwd);
  const spec={task,python:task.tools.approvedCommands.find(c=>c.command==='python3').path,
    options:()=>({cwd}),current,directory:task.directory,checkpoint:task.baselineHash,
    tests:[added],newTests:[added],production:['replies.py',helper]};
  await withPytestTrials(spec,async({before,after,run})=>{
    assert.equal(before.get(helper),null);
    assert.equal(after.get(helper).toString(),'VALUE = 1\n');
    const candidate=await run('candidate',[added]);
    assert.equal(candidate.code,0,candidate.stderr);
  });
});

test('a prerequisite test-new checkpoint supplies an unchanged explicit pytest selector to every trial and final replay',async t=>{
  const {task,ctx,cwd}=await setup(t,existing,true);
  const path=join(cwd,witness), node=witness+'::test_witness';
  const step=task.policy.checks.find(check=>check.name==='T3 Verify 1');
  const candidate=async()=>campaignPytestCheck(task,step,await snapshot(cwd),undefined,()=>({cwd}));
  const before=await candidate();
  assert.equal(before.status,'PASS',before.reason ?? before.data.stderr);
  await writeFile(path,witnessSuite+'\n# Changed outside current scope\n');
  assert.equal((await candidate()).status,'NOT VERIFIED');
  await rm(path);
  assert.equal((await candidate()).status,'NOT VERIFIED');
  await writeFile(path,witnessSuite);
  await writeFile(join(cwd,'replies.py'),fixed);
  await writeFile(join(cwd,existing),suite+regression);
  const check=async result=>{
    assert.equal(result.status,'PASS',JSON.stringify(result.failures));
    const proof=(await read(result.receipt)).checks.find(c=>c.name==='plan: '+step.name);
    assert.deepEqual(proof.coverage.argv,step.argv);
    assert.ok(proof.testRevision.original.nodes.includes(node));
    assert.deepEqual(proof.testRevision.red.nodes,[existing+'::test_final_transition']);
    assert.equal(proof.testRevision.green.executed,3);
    assert.ok(proof.coverage.execution.passedNames.includes(node));
  };
  const result=await verify(task,undefined,Infinity);
  await check(result);
  await completeMilestone(task,result);
  await check(await verify(await finalRefactorTask(ctx),undefined,Infinity));
});

test('a scoped container manifest is restorable in a differential trial, other manifests are not',async()=>{
  const {trialProduction}=await import('../plugins/deadlion/omp/pytest-campaign.mjs');
  const scope=['Dockerfile','src','scripts/gate.sh','package.json','pytest.ini'];
  const step={scope,milestones:['T26']};
  const task={refactor:{step:{scope}}};
  assert.equal(trialProduction(step,task,'Dockerfile'),true);
  assert.equal(trialProduction(step,task,'src/app.py'),true);
  assert.equal(trialProduction(step,task,'scripts/gate.sh'),true);
  assert.equal(trialProduction(step,task,'package.json'),false);
  assert.equal(trialProduction(step,task,'pytest.ini'),false);
  assert.equal(trialProduction(step,task,'tests/conftest.py'),false);
  assert.equal(trialProduction(step,task,'docker/Dockerfile'),false);
  assert.equal(trialProduction({scope:['.github/workflows/nightly.yml'],milestones:['T98']},
    {refactor:{step:{scope:['.github/workflows/nightly.yml']}}},'.github/workflows/nightly.yml'),true);
  assert.equal(trialProduction({scope:['.github/workflows/nightly.yml'],milestones:['T98']},
    {refactor:{step:{scope:[]}}},'.github/workflows/nightly.yml'),false);
  const nested={scope:['docker/Dockerfile']};
  assert.equal(trialProduction(nested,{refactor:{step:{scope:['docker/Dockerfile']}}},'docker/Dockerfile'),true);
  assert.equal(trialProduction({scope:['Dockerfile']},{refactor:{step:{scope:[]}}},'Dockerfile'),false);
  assert.equal(trialProduction({scope:['Dockerfile']},{refactorFinal:'campaign'},'Dockerfile'),true);
  const deploy={scope:['deployment/docker-compose.yml','migrations/env.py']};
  const deployTask={refactor:{step:{scope:['deployment/docker-compose.yml','migrations/env.py']}}};
  assert.equal(trialProduction(deploy,deployTask,'deployment/docker-compose.yml'),true);
  assert.equal(trialProduction({scope:['conftest.py']},{refactor:{step:{scope:['conftest.py']}}},'conftest.py'),false);
  assert.equal(trialProduction({scope:['pyproject.toml']},{refactor:{step:{scope:['pyproject.toml']}}},'pyproject.toml'),false);
});

test('a null witness pin accepts a fixture created by the milestone',async t=>{
  const {task,cwd}=await setup(t,added);
  await writeFile(join(cwd,'replies.py'),fixed);
  await writeFile(join(cwd,added),newModule);
  const current=await snapshot(cwd);
  const spec={task,python:task.tools.approvedCommands.find(c=>c.command==='python3').path,
    options:()=>({cwd}),current,directory:task.directory,checkpoint:task.baselineHash,
    tests:[added],newTests:[added],production:['replies.py'],witnessTestPins:{[added]:null}};
  await withPytestTrials(spec,async({before,run})=>{
    assert.equal(before.get(added),null);
    const candidate=await run('candidate',[added]);
    assert.equal(candidate.code,0,candidate.stderr);
  });
});

test('large final analyzer scope batches requested Python bytes without losing files',async()=>{
  const {analyzerBatches}=await import('../plugins/deadlion/omp/gate.mjs');
  const sources=Array.from({length:257},(_,i)=>'/repo/file'+i+'.py').concat('/repo/main.rs');
  const batches=await analyzerBatches(sources,async()=>65536);
  assert.deepEqual(batches.flat(),sources);
  assert.ok(batches.every(batch=>batch.length<=128));
  assert.ok(batches.filter(batch=>batch[0].endsWith('.py')).every(batch=>batch.length*65536<=4*1024*1024));
  await assert.rejects(analyzerBatches(['/repo/large.py'],async()=>5*1024*1024),/resource limit/);
});

test('final comparison accepts a later test-only append without replaying the historical red leg',async t=>{
  const {task,ctx,cwd}=await setup(t,existing,false,true);
  const path=join(cwd,existing);
  await writeFile(join(cwd,'replies.py'),fixed);
  await writeFile(path,suite+regression);
  const first=await verify(task,undefined,Infinity);
  assert.equal(first.status,'PASS',JSON.stringify(first.failures));
  await completeMilestone(task,first);
  const later=await openTask(ctx,'Extend accepted oracle');await bindMilestone(ctx,'T4',later);await activateMilestone(ctx,later);
  await writeFile(path,suite+regression+'\ndef test_open_stays_open():\n    assert transition("open", "open") == "open"\n');
  const second=await verify(later,undefined,Infinity);
  assert.equal(second.status,'PASS',JSON.stringify(second.failures));
  await completeMilestone(later,second);
  const result=await verify(await finalRefactorTask(ctx),undefined,Infinity);
  assert.equal(result.status,'PASS',JSON.stringify(result.failures));
  const proof=(await read(result.receipt)).checks.find(c=>c.name==='plan: T3 Verify 1');
  assert.equal(proof.testRevision.historical.source,first.source);
  assert.equal(proof.coverage.execution.passed,3);
  assert.ok(proof.coverage.execution.passedNames.includes(existing+'::test_open_stays_open'));
});

test('final comparison replays a replaced oracle on final production before crediting the new test suite',async t=>{
  const {task,ctx,cwd}=await setup(t,existing,false,true);
  const path=join(cwd,existing);
  await writeFile(join(cwd,'replies.py'),fixed);
  await writeFile(path,suite+regression);
  const first=await verify(task,undefined,Infinity);
  assert.equal(first.status,'PASS',JSON.stringify(first.failures));
  await completeMilestone(task,first);
  const later=await openTask(ctx,'Rename an existing test without changing its assertions');
  await bindMilestone(ctx,'T4',later);
  await activateMilestone(ctx,later);
  await writeFile(path,(suite+regression).replace('test_open_transition','test_open_transition_keeps_its_result'));
  const second=await verify(later,undefined,Infinity);
  assert.equal(second.status,'PASS',JSON.stringify(second.failures));
  await completeMilestone(later,second);
  const comparison=await verify(await finalRefactorTask(ctx),undefined,Infinity);
  assert.equal(comparison.status,'PASS',JSON.stringify(comparison.failures));
  const check=(await read(comparison.receipt)).checks.find(row=>row.name==='plan: T3 Verify 1');
  assert.ok(check.testRevision.historicalReplay.execution.passedNames.includes(existing+'::test_open_transition'));
  assert.ok(check.coverage.execution.passedNames.includes(existing+'::test_open_transition_keeps_its_result'));

  const {authorizeCampaignRun}=await import('../plugins/deadlion/omp/campaign-replay.mjs');
  const {reviewFinalOracle}=await import('../plugins/deadlion/omp/final-oracle-review.mjs');
  await authorizeCampaignRun(ctx);
  const final=await finalRefactorTask(ctx);
  const request={milestone:'T3',id:'T4',path:existing,reason:'Rename only; the assertion is identical.'};
  const retired=existing+'::test_open_transition';
  const replacement=existing+'::test_open_transition_keeps_its_result';
  const preview=await reviewFinalOracle(ctx,final,request);
  assert.deepEqual(preview.removed,[retired]);
  const args={...request,components:JSON.stringify({[retired]:[replacement]})};
  const proposal=await reviewFinalOracle(ctx,final,{...args,approval:'stale'});
  assert.equal(proposal.status,'PROPOSAL');
  assert.equal((await reviewFinalOracle(ctx,final,{...args,approval:proposal.challenge})).status,'REGISTERED');
  const checked=await verify(await finalRefactorTask(ctx),undefined,Infinity);
  assert.equal(checked.status,'PASS',JSON.stringify(checked.failures));
  const migration=(await read(checked.receipt)).checks.find(row=>row.name==='plan: T3 Verify 1');
  assert.deepEqual(migration.oracleMigrations[0].replacements,{[retired]:[replacement]});
});


test('final analyzer batches cannot certify a resource-truncated project graph', async()=>{
  const {finalAnalyzerCoverage}=await import('../plugins/deadlion/omp/gate.mjs');
  const py=['/repo/first.py','/repo/second.py'], rust=['/repo/lib.rs'];
  const complete={checked_tools:['python-complexity-graph','call-paths'],python_complexity_graph_coverage:{contextTruncated:false,unresolvedCalls:3}};
  assert.deepEqual(finalAnalyzerCoverage(py,complete),[]);
  assert.deepEqual(finalAnalyzerCoverage(rust,complete),[]);
  assert.match(finalAnalyzerCoverage(py,{...complete,python_complexity_context_truncated:true})[0],/context incomplete/);
  assert.match(finalAnalyzerCoverage(py,{...complete,python_complexity_graph_coverage:{contextTruncated:true}})[0],/context incomplete/);
  assert.match(finalAnalyzerCoverage(py,{checked_tools:['python-complexity-graph']})[0],/context incomplete/);
  assert.match(finalAnalyzerCoverage(rust,{...complete,call_paths_truncated:true})[0],/call paths incomplete/);
  assert.match(finalAnalyzerCoverage(rust,{checked_tools:['ast-grep']})[0],/call paths incomplete/);
  assert.deepEqual(finalAnalyzerCoverage(['/repo/index.ts'],{checked_tools:['ast-grep']}),[]);
});
