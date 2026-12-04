import {basename,dirname,join} from 'node:path';
import {digest,read,stateHome} from './evidence.mjs';
import {optional,state} from './refactor-state.mjs';
import {saveDurable} from './candidate-bundle.mjs';
import {catalogForSteps,prerequisiteProposal} from './campaign-check-catalog.mjs';
import {recordInherited} from './catalog-prerequisites.mjs';
import {checkedTree} from './campaign-review.mjs';
import {contains} from './coverage.mjs';
import {chargeAnalysis,timeLeft} from './execution.mjs';
import {deferredTestRefusal} from './deferred-prerequisite.mjs';
import {frozenTestGroup} from './prerequisite-contracts.mjs';

const hash=v=>digest(JSON.stringify(v));
const uuid=/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
const native=entry=>entry.argv[0]==='npm' || entry.argv[0]==='node' ||
  /^python(?:3(?:\.\d+)?)?$/.test(basename(entry.argv[0])) && entry.argv[1]==='-m' && entry.argv[2]==='pytest' || basename(entry.argv[0])==='pytest';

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
      if(before.steps[row.parent] && current.revisionCauses?.includes(after.cause) && after.steps[row.parent]?.depends.includes(id))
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

async function failedParent(current,milestone,origin,signal){
  for(const [id,parent] of Object.entries(current.retired??{})){
    if(parent!==milestone || !uuid.test(id))continue;
    signal?.throwIfAborted();
    const dir=join(stateHome(),id), t=await optional(join(dir,'task.json'));
    if(!matchingAttempt(t,id,dir,current,parent,origin))continue;
    const last=t.last;
    if(!last?.receipt || dirname(last.receipt)!==dir || t.recovery.lastDecision.receipt!==last.receipt || !t.receipts?.includes(last.receipt))continue;
    const e=await read(last.receipt);
    if(validRefusal(e,t,current))return t;
  }
}

function canInherit(current,row,tree){
  const child=current.steps[row.child], parent=current.steps[row.parent], status=current.milestones[row.parent];
  if(current.results[row.parent] || !parent.scope.some(p=>!child.scope.some(s=>contains(s,p))))return false;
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
  const rows=prerequisiteProposal(current).rows.filter(r=>ids.has(r.child) && canInherit(current,r,tree));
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
    const author=await failedParent(current,origin.author,origin,signal);
    if(!author)continue;
    const task=deferred ? await deferredTestRefusal(current,dir,row,origin) : author;
    if(!task)continue;
    const next={...current,checkCatalog:{...current.checkCatalog}};
    recordInherited(next,row,{...origin,authorTask:author.id,authorReceipt:author.last.receiptHash,task:task.id,receiptHash:task.last.receiptHash});
    const {checks,missing}=await catalogForSteps(next,[current.steps[row.child]],tree);
    if(missing.length || !row.indices.every((_,i)=>checks.some(c=>c.name===`${row.child} Verify ${i+1}`)))continue;
    await checkedTree(current,dir,task,signal);
    signal?.throwIfAborted();
    return next.checkCatalog;
  }
}
