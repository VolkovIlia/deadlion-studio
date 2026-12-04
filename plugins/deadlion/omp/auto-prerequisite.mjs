import {basename,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execute} from './process.mjs';
import {digest,read,stateHome} from './evidence.mjs';
import {optional,state} from './refactor-state.mjs';
import {saveDurable} from './candidate-bundle.mjs';
import {catalogForSteps,prerequisiteProposal} from './campaign-check-catalog.mjs';
import {nestedCandidates,recordInherited} from './catalog-prerequisites.mjs';
import {checkedTree} from './campaign-review.mjs';
import {contains} from './coverage.mjs';
import {chargeAnalysis,timeLeft} from './execution.mjs';
import {deferredTestRefusal} from './deferred-prerequisite.mjs';
import {frozenTestGroup} from './prerequisite-contracts.mjs';
import {boundaryOrigin} from './boundary-grant.mjs';

const hash=v=>digest(JSON.stringify(v));
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const uuid=/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
const native=entry=>entry.argv[0]==='npm' || entry.argv[0]==='node' ||
  /^python(?:3(?:\.\d+)?)?$/.test(basename(entry.argv[0])) && entry.argv[1]==='-m' && entry.argv[2]==='pytest' || basename(entry.argv[0])==='pytest';

function registeredEdge(current,row,before,after){
  const prior=before.steps[row.parent], parent=after.steps[row.parent];
  if(!prior || !parent?.depends.includes(row.child) || !current.revisionCauses?.includes(after.cause))return false;
  return !(row.root || row.boundaryParent) || same(parent,current.steps[row.parent]) &&
    same(prior,{...parent,depends:after.steps[row.child].depends});
}

// Registered technical revisions (unlike a candidate plan or an operator preview)
// record the failed parent and cause. Walk the hash chain once, newest first.
async function origins(current,dir,rows,signal){
  const found=new Map(), pending=new Map(rows.map(row=>[row.child,row]));
  let after=await read(join(dir,'plans',current.revision+'.json')), expected=current.planHash;
  for(let rev=current.revision;pending.size && rev>current.checkCatalog.revision.revision;rev--){
    signal?.throwIfAborted();
    const before=await read(join(dir,'plans',(rev-1)+'.json'));
    if(after.planHash!==expected || hash(after.steps)!==expected || before.planHash!==after.parent || hash(before.steps)!==after.parent)
      throw new Error('Registered technical plan history changed');
    for(const [id,row] of pending){
      if(!after.steps[id] || hash(after.steps[id])!==row.declaration){pending.delete(id);continue;}
      if(Object.hasOwn(before.steps,id))continue;
      pending.delete(id);
      if(registeredEdge(current,row,before,after))
        found.set(id,{author:after.id,revision:rev-1,planHash:before.planHash,cause:after.cause});
    }
    expected=before.planHash;after=before;
  }
  return found;
}

function matchingAttempt(t,id,dir,current,parent,origin){
  const ref=t?.refactor;
  return t?.autonomous && t.id===id && t.directory===dir && t.root===current.root &&
    ref?.campaign===current.id && ref.id===parent && ref.session===current.selection.session &&
    ref.revision===origin.revision && ref.planHash===origin.planHash &&
    t.catalogRevision===current.checkCatalog.challenge && t.recovery?.lastDecision?.signature===origin.cause;
}

function validRefusal(e,t,current){
  return hash(e)===t.last.receiptHash && e.task===t.id && e.baselineHash===t.baselineHash &&
    e.policy?.campaignGrant===t.catalogRevision && e.receiptScope?.mission===current.id &&
    e.stableInputs===true && ['FAIL','NOT VERIFIED','INCONCLUSIVE'].includes(e.status);
}

async function failedParent(current,directory,milestone,origin,signal){
  for(const [id,parent] of Object.entries(current.retired??{})){
    if(parent!==milestone || !uuid.test(id))continue;
    signal?.throwIfAborted();
    const dir=join(stateHome(),id), t=await optional(join(dir,'task.json'));
    if(!matchingAttempt(t,id,dir,current,parent,origin) || t.refactor.directory!==directory)continue;
    const last=t.last;
    if(!last?.receipt || dirname(last.receipt)!==dir || t.recovery.lastDecision.receipt!==last.receipt || !t.receipts?.includes(last.receipt))continue;
    const e=await read(last.receipt);
    if(validRefusal(e,t,current))return {task:t,gate:e};
  }
}

// Legacy receipts stored the reporter's normalized failed definition in reason,
// not a separate node field. Never extract an identity from pytest stdout.
async function refusedNode(current,row,gate,tree,signal){
  const [path]=current.steps[row.child].scope;
  const check=gate.checks.find(c=>c.name===`plan: ${row.parent} Verify 1`), stats=check?.coverage?.execution;
  if(!check?.executed || check.status!=='FAIL' || check.failureKind!=='TEST_ASSERTION' || check.data?.code!==1 ||
    stats?.source!=='pytest phase report' || stats.incomplete!==true || !Array.isArray(stats.passedNames) ||
    stats.passedNames.length!==stats.passed || !same(check.coverage.paths,[path]))return;
  const prefix=`candidate: test call failed: ${path}::`, reason=check.reason;
  if(typeof reason!=='string' || !reason.startsWith(prefix))return;
  const name=reason.slice(prefix.length), node=path+'::'+name;
  if(!/^test_[A-Za-z0-9_]+$/.test(name) || stats.passedNames.some(id=>id===node || id.startsWith(node+'[')))return;
  const parser=fileURLToPath(new URL('frozen-test-node.py',import.meta.url));
  const result=await execute(['python3','-I','-S',parser,join(current.root,path),tree.files[path][1][1],name],
    {cwd:dirname(parser),env:{PATH:'/usr/bin:/bin'},timeout:5000,maxBytes:4096,signal});
  if(result.code===0)return node;
}

function nestedRefusal(current,row,{task,gate},checks){
  const scope=current.steps[row.child].scope, prior={...current.steps[row.parent],depends:current.steps[row.child].depends};
  const policy=gate.policy.checks.filter(c=>c.campaignCatalog && c.milestones?.includes(row.parent));
  // Earlier receipts predate the explicit capsule interpreter pin; the original
  // command and contracts runtime must still match byte for byte.
  const legacy=checks.map(({requiredPytestNode,codegenPython,...check},i)=>policy[i]?.codegenPython ? {...check,codegenPython} : check);
  if(!same(task.refactor.step,prior) || !same(legacy,policy) || checks.length!==2 ||
    gate.status!=='FAIL' || task.last.status!==gate.status || task.last.source!==gate.source ||
    gate.receiptScope.task!==task.id || gate.receiptScope.baselineHash!==task.baselineHash ||
    !same(gate.paths,scope) || !same(gate.receiptScope.changedPaths,scope))return false;
  const passed=gate.checks.find(c=>c.name==='plan: '+checks[1].name);
  return passed?.executed && passed.status==='PASS';
}

function canInherit(current,row,tree){
  const child=current.steps[row.child], parent=current.steps[row.parent], status=current.milestones[row.parent];
  if(current.results[row.parent])return false;
  if(row.boundaryParent)return status==='REPLANNING';
  if(row.root)return status==='REPLANNING' && frozenTestGroup(current,row,tree);
  if(!parent.scope.some(p=>!child.scope.some(s=>contains(s,p))))return false;
  if(status==='DEFERRED')return frozenTestGroup(current,row,tree);
  return !['BLOCKED','CANCELLED'].includes(status) && row.indices.every(i=>native(current.checkCatalog.revision.catalog[i]));
}

// Caller holds the campaign lock, has validated the explicit owner/run, and has
// a clean, released checkout. No command, witness nomination or review digest is accepted here.
export async function inheritReady(current,dir,ready,tree,signal){
  const grant=current.checkCatalog;
  if(!grant || !ready.some(s=>!Object.hasOwn(grant.revision.declarations,s.id)))return;
  if(hash(tree)!==current.checkpoint)return;
  const ids=new Set(ready.map(s=>s.id));
  const rows=[...prerequisiteProposal(current).rows,...nestedCandidates(current,grant.revision,ready)]
    .filter(r=>ids.has(r.child) && canInherit(current,r,tree));
  if(!rows.length)return;
  const meter=current.execution, start=Date.now();
  const ms=Math.min(timeLeft(meter,start),meter.operationMs??120000,2**31-1);
  if(ms<=0)return;
  const deadline=AbortSignal.timeout(ms);
  const bounded=signal ? AbortSignal.any([signal,deadline]) : deadline;
  let next;
  try {
    next=await inheritedCatalog(current,dir,rows,tree,bounded);
    bounded.throwIfAborted();
    if(next)current.checkCatalog=next;
  } finally {
    chargeAnalysis(meter,start);
    if(next || meter.analysisMs!=null)await saveDurable(state(dir),current);
  }
}

async function inheritedCatalog(current,dir,rows,tree,signal){
  const source=await origins(current,dir,rows,signal);
  for(const row of rows){
    const origin=source.get(row.child);
    if(!origin)continue;
    const deferred=current.milestones[row.parent]==='DEFERRED';
    if(!deferred && origin.author!==row.parent)continue;
    const refusal=await failedParent(current,dir,origin.author,origin,signal);
    if(!refusal)continue;
    const author=refusal.task, task=deferred ? await deferredTestRefusal(current,dir,row,origin) : author;
    if(!task)continue;
    if(row.boundaryParent){
      const parent=await catalogForSteps(current,[current.steps[row.parent]],tree);
      if(parent.missing.length)continue;
      origin.boundary=await boundaryOrigin(current,dir,row,refusal,tree,parent.checks);
      if(!origin.boundary)continue;
    }
    if(row.root){
      origin.node=await refusedNode(current,row,refusal.gate,tree,signal);
      if(!origin.node)continue;
    }
    const next={...current,checkCatalog:{...current.checkCatalog}};
    recordInherited(next,row,{...origin,authorTask:author.id,authorReceipt:author.last.receiptHash,task:task.id,receiptHash:task.last.receiptHash});
    const {checks,missing}=await catalogForSteps(next,[current.steps[row.child]],tree);
    if(missing.length || !row.indices.every((_,i)=>checks.some(c=>c.name===`${row.child} Verify ${i+1}`)))continue;
    if(row.root){
      const parent=await catalogForSteps(next,[current.steps[row.parent]],tree);
      if(parent.missing.length || !nestedRefusal(current,row,refusal,parent.checks))continue;
    }
    await checkedTree(current,dir,task,signal);
    signal?.throwIfAborted();
    return next.checkCatalog;
  }
}
