import {basename,isAbsolute,join} from 'node:path';
import {readFile} from 'node:fs/promises';
import {loadCheckpointBytes} from './candidate-bundle.mjs';
import {contains,documentation} from './coverage.mjs';
import {stateHome,read,digest} from './evidence.mjs';
import {state} from './refactor-state.mjs';
import {catalogRevision} from './campaign-check-catalog.mjs';
import {relatedCodegenRuntime} from './pytest-codegen-group.mjs';
import {runCandidatePytest,runFinalPytest,withPytestTrials} from './pytest-workspace.mjs';
import {candidateEvidence,finalEvidence,preserveFinalOracle,preserveNegativeAssertions,provePytestRevision} from './pytest-revision.mjs';
import {budgetPath,checkerPath,frozenBoundary} from './boundary-grant.mjs';
import {explicitPytestFiles} from './plan-check-proposal.mjs';

const pytestModule = /^tests\/(?:[\w.-]+\/)*test_[\w.-]+\.py$/;
const delegatedPytest = step => step.campaignCatalog && step.type==='functional' &&
  (step.cwd??'.')==='.' && step.argv[1]==='-m' && step.argv[2]==='pytest';

// A test-only task or a check of unchanged tests does not need a differential proof.
export function revisionContext(task,baseline,current,paths,testInput,final){
  if(!task.policy.tests && !task.policy.checks?.some(c=>c.type==='functional'))return;
  const production=paths.filter(p=>!testInput.test(p) && !documentation(p));
  const stage = task.refactor?.step;
  const mixedPython = task.catalogRevision && stage &&
    (production.length || stage.scope.some(p=>p.endsWith('.py') && !testInput.test(p))) &&
    task.policy.checks?.some(delegatedPytest);
  const newTests = new Set(mixedPython ? paths.filter(p=>pytestModule.test(p) && !Object.hasOwn(baseline.files,p)) : []);
  if(!production.length && !newTests.size && !final)return;
  const tests=paths.filter(p=>testInput.test(p) && (baseline.files[p] || newTests.has(p) || final?.latest?.has(p) || /(?:conftest\.py|pytest\.ini)$/.test(p)));
  return tests.length || final ? {tests,newTests,production,current,final} : undefined;
}

export function revisionDeficit(ctx,checks){
  if(!ctx)return;
  const covered=new Set(checks.filter(c=>c.status==='PASS' && c.testRevision).flatMap(c=>Object.keys(c.testRevision.files)));
  for(const c of checks)if(c.status==='PASS' && c.boundaryBudget?.originalGate===0 &&
    c.boundaryBudget.changedModules.length && ctx.current?.files[budgetPath]?.[1]?.[1]===c.boundaryBudget.after)
    covered.add(budgetPath);
  for(const [path,row] of ctx.final?.latest??[]){
    if(same(row.identity,ctx.current.files[path]?.[1]) && row.checks.some(name=>checks.some(c=>c.name===name && c.status==='PASS' && c.executed && !c.reusedEvidence)))covered.add(path);
  }
  const missing=ctx.tests.filter(p=>!covered.has(p));
  if(missing.length)checks.push({name:'tests changed with production code',status:'NOT VERIFIED',
    reason:'No frozen regression proof for the changed test bytes: '+missing.join(', ')});
}

const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);

// Historical red belongs to its original checkpoint, not the final tree.
function trial(task,step,ctx){
  if(!ctx || !task.catalogRevision || !delegatedPytest(step))return;
  const {current}=ctx;
  if(task.refactorFinal){
    const prior=ctx.final?.get('plan: '+step.name);
    if(!prior)return;
    return {current,directory:join(stateHome(),prior.task),checkpoint:prior.checkpoint,tests:Object.keys(prior.files),
      newTests:prior.newTests??[],production:prior.production,prior};
  }
  if(!task.refactor)return;
  const tests=ctx.tests.filter(p=>step.scope.some(s=>contains(s,p)));
  if(tests.length)return {current,directory:task.directory,checkpoint:task.baselineHash,tests,
    newTests:tests.filter(p=>ctx.newTests.has(p)),production:ctx.production};
}

// Restore every frozen input the milestone declared, except runner
// configuration: package manifests, lockfiles, pytest hooks and Python package
// metadata can select or configure the runner. Other data (compose manifests,
// workflows, scripts, generated schema) cannot.
const runnerConfig = /(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|pytest\.ini|conftest\.py|tox\.ini|setup\.cfg|pyproject\.toml|[^/]+\.pth)$/;
export function trialProduction(step,task,p){
  if(runnerConfig.test(p))return false;
  if(p.endsWith('.py'))return step.scope.some(s=>contains(s,p));
  return step.scope.includes(p) && Boolean(task.refactorFinal || task.refactor?.step.scope.includes(p));
}

async function regressionCheck(task,step,ctx,spec,python,options){
  const name='plan: '+step.name;
  const targets=explicitPytestFiles(step.argv.slice(3));
  if(!spec.tests.every(p=>pytestModule.test(p) && targets?.has(p)) ||
     !spec.newTests.every(p=>step.scope.includes(p) && (task.refactorFinal || task.refactor.step.scope.includes(p))) ||
     !spec.production.length || !spec.production.every(p=>trialProduction(step,task,p)))
    throw new Error('Differential proof needs an explicit pytest target and scoped frozen production inputs');
  const result=await withPytestTrials({...spec,witnessTestPins:step.witnessTestPins,codegenPython:step.codegenPython,task,step,python,options},
    inputs=>provePytestRevision({step,tests:spec.tests,...inputs}));
  const {status,data,reason,failureKind,phase,...trials}=result;
  const prior=ctx.final?.get(name);
  if(prior && status==='PASS'){
    const observed=new Set(trials.red.nodes);
    if(!prior.red.nodes.every(id=>observed.has(id)))throw new Error('Final comparison lost a previously verified regression: '+name);
  }
  const testRevision=status==='PASS' ? {files:Object.fromEntries(spec.tests.map(p=>[p,spec.current.files[p][1]])),
    ...(spec.newTests.length && {newTests:spec.newTests}),production:spec.production,...trials} : undefined;
  return {name,status,reason,failureKind,phase,executed:!!data && (!phase || phase==='candidate'),data:data??{stdout:'',stderr:''},testRevision};
}


async function acceptedOracle(task,ctx,path,identity,source,name,reviewed){
  const next=ctx.current.files[path]?.[1];
  if(same(identity,next))return;
  const history=ctx.final?.history?.get(path)??[];
  const order=ctx.final?.order?.get(source);
  if(order===undefined)throw new Error('Missing historical oracle checkpoint: '+path);
  const later=history.filter(row=>ctx.final.order.get(row.source)>order);
  const latest=later.at(-1);
  if(!latest?.checks.length || !same(latest.identity,next) || !Number.isInteger(next?.[0]))
    throw new Error('Final oracle differs from its accepted checkpoint: '+path);
  const readBefore=async(row,expected)=>{
    const frozen=await loadCheckpointBytes(join(stateHome(),row.task),row.checkpoint);
    if(!same(frozen.tree.files[path]?.[1],expected))throw new Error('Historical oracle lineage changed: '+path);
    return frozen.blobs.get(expected?.[1]);
  };
  const candidate=await readFile(join(task.root,path));
  if(digest(candidate)!==next[1])throw new Error('Final oracle bytes changed: '+path);
  const original=await readBefore(later[0],identity);
  let before=original, preceding=identity;
  for(const [index,row] of later.entries()){
    const successor=later[index+1];
    const after=successor ? await readBefore(successor,row.identity) : candidate;
    try { await preserveFinalOracle(path,before,after,row.replacements); }
    catch (error) {
      const review=ctx.final.reviews?.find(item=>item.check===name && item.path===path &&
        item.descendantSource===row.source && same(item.before,preceding) && same(item.after,row.identity));
      if(review){
        const retained=review.priorNegativeNodes.filter(node=>node.startsWith(path+'::') && !review.removed.includes(node));
        await preserveNegativeAssertions(path,before,after,retained);
        reviewed.push(review);
        before=after;
        preceding=row.identity;
        continue;
      }
      if (/revision must only add new test definitions|rewrites historical test definitions/.test(error.message))
        return {path,original,identity,reason:error.message};
      throw error;
    }
    before=after;
    preceding=row.identity;
  }
}

async function replayTestOnlyAmendments(task,step,ctx,spec,python,options,changed){
  const prior=spec?.prior;
  const targets=explicitPytestFiles(step.argv.slice(3));
  if(!prior || changed.some(({path})=>!Object.hasOwn(prior.files,path)) ||
      !spec.tests.every(path=>pytestModule.test(path) && targets?.has(path)) ||
      !spec.production.length || !spec.production.every(path=>trialProduction(step,task,path)))return;
  return withPytestTrials({...spec,acceptedTestPins:prior.files,witnessTestPins:step.witnessTestPins,
    codegenPython:step.codegenPython,task,step,python,options},async ({amendments,...inputs})=>{
    if(changed.some(({path})=>!Object.hasOwn(amendments,path)))return;
    const proof=await provePytestRevision({step,tests:spec.tests,...inputs});
    if(proof.status!=='PASS' || !prior.red.nodes.every(node=>proof.red.nodes.includes(node)) ||
        !(prior.original?.nodes??[]).every(node=>proof.original.nodes.includes(node)))return;
    return amendments;
  });
}

async function finalPytest(task,step,current,ctx,spec,python,options){
  const prior=spec?.prior, name='plan: '+step.name;
  const historical=ctx.final?.executions?.get(name);
  const changed=[], reviewed=[];
  const observe=async(path,pin,source)=>{
    const failure=await acceptedOracle(task,ctx,path,pin,source,name,reviewed);
    if(failure)changed.push(failure);
  };
  if(prior)for(const [path,pin] of Object.entries(prior.files))await observe(path,pin,prior.source);
  for(const [path,pin] of Object.entries(step.witnessTestPins??{})){
    if(same(current.files[path]?.[1],pin) || prior?.files[path])continue;
    const accepted=historical?.pins[path];
    const created=pin===null && ctx.final.history.get(path)?.some(row=>row.source===historical?.source && same(row.identity,accepted) && row.checks.includes(name));
    if(!accepted || !same(pin,accepted) && !created)throw new Error('Changed interface test requires accepted differential proof: '+path);
    await observe(path,accepted,historical.source);
  }
  // Ordinary and invariant selectors are also oracles. Later test-only
  // milestones may extend them, but cannot silently remove or weaken them.
  for(const [path,pin] of Object.entries(historical?.pins??{}))
    if(pin && !prior?.files[path])await observe(path,pin,historical.source);
  const amendments=changed.length ? await replayTestOnlyAmendments(task,step,ctx,spec,python,options,changed) : undefined;
  const paths=[...(ctx.final?.latest??[])].filter(([path,row])=>same(current.files[path]?.[1],row.identity)).map(([path])=>path);
  const args=step.argv.slice(3), serialNode=boundInvariantNode(step,args);
  let restore;
  if(step.boundary && !prior){
    const frozen=await frozenBoundary(step.boundary);
    restore=new Map([step.boundary.oracle,checkerPath].map(p=>[p,frozen.blobs.get(frozen.tree.files[p][1][1])]));
  }
  if(step.boundary && step.milestones[0]===step.boundary.parent && !prior)
    throw new Error('Resumed boundary checker requires an accepted differential pytest regression');
  const workspace={...spec,task,step,current,python,options,codegenPython:step.codegenPython,serialNode,restore};
  let replay;
  const replayed=new Set();
  if(changed.length && !amendments){
    const historic=new Map(restore);
    for(const {path,original,identity,reason} of changed){
      if(!Buffer.isBuffer(original) || digest(original)!==identity?.[1] || historic.has(path))throw new Error(reason);
      historic.set(path,original);
      replayed.add(path);
    }
    const outcome=await runFinalPytest({...workspace,restore:historic},paths,args);
    replay=finalEvidence(outcome,step,prior,historical?.nodes);
    if(replay.status!=='PASS')return {name,...replay,executed:true,
      reason:"Historical oracle on final production: "+(replay.reason??replay.status)};
  }
  const retired=new Set(reviewed.flatMap(row=>row.removed));
  const required=reviewed.flatMap(row=>Object.values(row.replacements).flat());
  const isCurrent=node=>!retired.has(node) && !replayed.has(node.split('::',1)[0]);
  const remaining=prior && Object.fromEntries(['added','replaced','original','red','green'].map(key=>{
    const value=prior[key];
    return [key,Array.isArray(value) ? value.filter(isCurrent) : value && {...value,nodes:value.nodes?.filter(isCurrent)}];
  }));
  const result=await runFinalPytest(workspace,paths,args);
  const verdict=finalEvidence(result,step,remaining,[...(historical?.nodes??[]).filter(isCurrent),...required]);
  const testRevision=prior && verdict.status==='PASS' ? {
    files:Object.fromEntries(Object.keys(prior.files).map(path=>[path,current.files[path][1]])),
    production:prior.production,...(prior.newTests?.length && {newTests:prior.newTests}),
    added:prior.added,replaced:prior.replaced,original:prior.original,red:prior.red,
    historical:{source:prior.source,task:prior.task,checkpoint:prior.checkpoint,basis:'accepted milestone differential proof'},
    green:{executed:verdict.execution.passed,nodes:prior.green.nodes},
    ...(amendments && {testAmendments:amendments}),
    ...(replay && {historicalReplay:{files:Object.fromEntries(changed.map(({path,identity})=>[path,identity])),
      execution:replay.execution}})
  }:undefined;
  return {name,executed:true,...verdict,testRevision,
    ...(replay && {historicalReplay:{files:[...replayed], execution:replay.execution}}),
    ...(reviewed.length && {oracleMigrations:reviewed.map(({path,successor,removed,replacements,originalReceipt,successorReceipt})=>
      ({path,successor,removed,replacements,originalReceipt,successorReceipt}))})};
}

function checkWitnessPins(step,current,spec){
  for(const [path,pin] of Object.entries(step.witnessTestPins??{})){
    if(JSON.stringify(current.files[path]?.[1])!==JSON.stringify(pin) && !spec?.tests.includes(path))
      throw new Error('Changed interface test requires a differential proof: '+path);
  }
}

function boundInvariantNode(step,args){
  if(step.type!=='invariant' || step.invariants?.length!==1)return;
  const [node]=step.invariants;
  if(Object.values(step.obligations??{}).includes(node) && args.includes(node))return node;
}

export async function campaignPytestCheck(task,step,current,ctx,options){
  if(!task.catalogRevision || !step.campaignCatalog || !['functional','invariant'].includes(step.type) ||
      (step.cwd??'.')!=='.' || !/^python(?:3(?:\.\d+)?)?$/.test(basename(step.argv[0])) ||
      step.argv[1]!=='-m' || step.argv[2]!=='pytest')return;
  const name='plan: '+step.name;
  try {
    const python=task.tools.approvedCommands.find(c=>c.command===step.argv[0] && c.cwd===task.root)?.path;
    if(!python || !isAbsolute(python))throw new Error('Missing pinned pytest executable');
    if(!step.codegenPython && (task.refactor || task.refactorFinal)){
      const campaign=await read(state(task.refactor?.directory??task.refactorFinal));
      if(campaign.root!==task.root || campaign.checkCatalog?.challenge!==task.catalogRevision)
        throw new Error('Campaign changed before deriving codegen runtime');
      const revision=catalogRevision(campaign);
      const codegenPython=await relatedCodegenRuntime(step,revision);
      if(codegenPython){
        if(codegenPython.path!==python)throw new Error('Codegen interpreter differs from approved pytest executable');
        step={...step,codegenPython};
      }
    }
    const spec=trial(task,step,ctx);
    if(task.refactorFinal && ctx?.final)return await finalPytest(task,step,current,ctx,spec,python,options);
    checkWitnessPins(step,current,spec);
    if(spec)return await regressionCheck(task,step,ctx,spec,python,options);
    if(step.boundary && step.milestones[0]===step.boundary.parent)
      throw new Error('Resumed boundary checker requires a fresh differential pytest regression');
    const scope=task.refactor?.step.scope??step.scope;
    const paths=Object.keys(current.files).filter(p=>!current.files[p][0] &&
      step.scope.some(s=>contains(s,p)) && scope.some(s=>contains(s,p)));
    const args=step.argv.slice(3), serialNode=boundInvariantNode(step,args);
    let restore;
    if(step.boundary){
      const frozen=await frozenBoundary(step.boundary);
      restore=new Map([step.boundary.oracle,checkerPath].map(p=>[p,frozen.blobs.get(frozen.tree.files[p][1][1])]));
    }
    const result=await runCandidatePytest({task,step,current,python,options,codegenPython:step.codegenPython,serialNode,restore},paths,args);
    return {name,executed:true,...candidateEvidence(result,step)};
  } catch(error){
    if(options().signal?.aborted)throw error;
    return {name,status:'NOT VERIFIED',reason:error.message,data:{stdout:'',stderr:''}};
  }
}
