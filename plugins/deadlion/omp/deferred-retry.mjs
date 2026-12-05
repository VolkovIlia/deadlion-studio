import {basename,join} from 'node:path';
import {emptyPytestReport} from './blocker-inputs.mjs';
import {readBundle,saveDurable} from './candidate-bundle.mjs';
import {catalogRevision} from './campaign-check-catalog.mjs';
import {approvedDeclaration,declaration} from './catalog-prerequisites.mjs';
import {pytestNodeFile} from './catalog-invariants.mjs';
import {contains} from './coverage.mjs';
import {accepted,recordedRefusal,frozenPlan} from './deferred-prerequisite.mjs';
import {digest,snapshot} from './evidence.mjs';
import {exhausted,limit} from './execution.mjs';
import {campaignPreflight} from './mission-preflight.mjs';
import {activeOperation} from './operations.mjs';
import {optional,state} from './refactor-state.mjs';

const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const hash=value=>digest(JSON.stringify(value));

export function retryOwner(ctx,current) {
  const session=ctx.sessionManager?.getSessionId();
  return !!session && ctx.agent?.kind==='main' && session===current.selection?.session &&
    ['campaign','run'].includes(current.selection.kind);
}

async function refusal(current,directory,id) {
  const blocker=current.blockers?.[id];
  if(!blocker || Object.keys(blocker.tools??{}).length || blocker.commands?.length)return;
  const previous=await recordedRefusal(current,directory,id,blocker);
  if(!previous)return;
  const {task,gate,ref,record}=previous;
  if(!finishedOwnerAttempt(task,current.selection.session) || !retainsAuthority(current,task,gate))return;
  const requalified = requalifiable(gate,ref.step,record);
  if(!scopedFailure(gate,ref.step) && !unchangedCheckout(gate) && !requalified ||
      !same(current.steps[id],ref.step) || !await frozenPlan(directory,ref))return;
  const failure=gate.checks.find(c=>['FAIL','NOT VERIFIED'].includes(c.status) && c.reason===record.reason);
  if(!failure || !task.last.failures?.some(f=>f.name===failure.name && f.status===failure.status && f.reason===record.reason))return;
  if(!retryableFailure(current,failure,record,task))return;
  return {reason:record.reason,receiptHash:task.last.receiptHash,task:task.id,ref:task.refactor,deferred:blocker.record,
    ...(requalified ? {requalification:failure.requalification} : {})};
}

function finishedOwnerAttempt(task,session) {
  const op=task.lastOperation;
  if(activeOperation(task) || !op?.collected && ['COMPLETE','PENDING'].includes(op?.status))return false;
  return task.autonomous && task.refactor.session===session && !exhausted(task) && task.corrections<limit(task.maxCorrections);
}

function scopedFailure(gate,step) {
  return gate.receiptScope.kind==='CHANGED_SCOPE' && gate.paths.length &&
    gate.paths.every(path=>step.scope.some(scope=>contains(scope,path))) &&
    !gate.checks.some(check=>check.restartRequired || check.requalification);
}

// A changed verifier input can never be requalified by the old receipt; the
// fresh attempt is what surfaces the native requalification question.
function requalifiable(gate,step,record) {
  const changed = Object.keys(record.inputs ?? {}).filter(path => path);
  return gate.receiptScope.kind==='CHANGED_SCOPE' && !!gate.checks.some(check=>check.requalification) &&
    changed.length > 0 && changed.every(path=>step.scope.some(scope=>contains(scope,path)));
}

// The controller itself withheld an implementation that never reached the
// checkout. That refusal names no path, so the milestone scope is the record.
function unchangedCheckout(gate) {
  return gate.receiptScope.kind==='UNCHANGED_CHECKOUT' && gate.status==='NOT VERIFIED' && !gate.paths.length &&
    !gate.checks.some(check=>check.restartRequired || check.requalification);
}

function retainsAuthority(current,task,gate) {
  const grant=current.checkCatalog;
  if(!same(task.policy,gate.policy))return false;
  if(task.catalogRevision!==grant?.challenge || gate.policy.campaignGrant!==task.catalogRevision)return false;
  if(!grant)return true;
  const checks=task.policy.checks?.filter(c=>c.campaignCatalog)??[];
  if(hash(checks)!==task.catalogSelection)return false;
  const entries=[...grant.revision.catalog,...grant.bindings??[]];
  return checks.filter(c=>c.type==='invariant').every(check=>entries.some(entry=>
    entry.name===check.name && Object.keys(entry).every(key=>same(entry[key],check[key]))));
}

function retryableFailure(current,failure,record,task) {
  const inputs=Object.entries(record.inputs??{});
  if(failure.reusedEvidence)return false;
  if(failure.requalification)return true;
  if(failure.name==='milestone changes')
    return !inputs.length && record.reason==='No changes from the milestone checkpoint' &&
      record.checkpoint!==current.checkpoint;
  // A fresh attempt never carries the old PASS: a selector that still selects
  // nothing fails again through its own gate, and the retry history bounds it.
  if(!emptyPytestReport(failure))return !inputs.length &&
    (failure.executed===true || failure.name==='structural ratchet');
  const check=failedPytestCheck(failure,task.policy);
  if(!check)return false;
  // Older controllers mistook pytest selectors (and sometimes the -m module) for
  // absent files by matching unrelated config/version warnings in pytest stderr.
  const module=check.argv[1]==='-m' && check.argv[2]==='pytest';
  if(basename(check.argv[0])!=='pytest' && !module)return false;
  const pseudo=new Set(check.argv.filter(pytestNodeFile).map(arg=>join(check.cwd??'.',arg)));
  if(module)pseudo.add(join(check.cwd??'.','pytest'));
  return inputs.every(([path,value])=>value===null && pseudo.has(path));
}

function failedPytestCheck(failure,policy) {
  const check=failure.name==='functional tests' ? {argv:policy.tests,scope:policy.testsScope} :
    policy.checks?.find(c=>'plan: '+c.name===failure.name);
  const observed=failure.coverage;
  if(check?.argv && same(check.argv,observed.argv) && same(check.scope,observed.paths) &&
      same(check.obligations,observed.obligations) && same(check.invariants,observed.invariants))return check;
}

async function admitted(current,directory,step,grant) {
  const proof=await refusal(current,directory,step.id);
  if(!proof)return;
  // refusal already pins the exact revision that declared this attempt, so a
  // milestone added by any later revision is retryable, not only revision 1.
  const pinned=await frozenPlan(directory,proof.ref);
  if(!pinned?.[step.id] || declaration(pinned[step.id])!==declaration(step))return;
  if(grant && grant.declarations[step.id]!==declaration(step) &&
      approvedDeclaration(current,step.id)!==hash(step))return;
  for(const dep of step.depends)if(!await accepted(current,directory,dep))return;
  return proof;
}

function openCheckpoint(ctx,current,tree) {
  return retryOwner(ctx,current) && current.status==='ACTIVE' && !current.pendingRestore && !Object.keys(current.reapplied??{}).length &&
    !exhausted(current.execution??{}) && current.planningStop?.checkpoint!==current.checkpoint && hash(tree)===current.checkpoint;
}

function retryDue(current,{id,depends}) {
  return current.milestones?.[id]==='DEFERRED' && !current.results[id] && depends.every(dep=>current.results[dep]) &&
    !current.retryHistory?.[id]?.some(row=>row.checkpoint===current.checkpoint);
}

// A preserved bundle proves the deferred attempt's own bytes at this checkpoint.
// Any other bundle is stale: the fresh attempt starts from the checkpoint, never
// from unverified bytes, and the caller applies the selected one under its lock.
async function candidateLineage(current,id,proof) {
  for(const bundle of [...(current.candidates?.[id]??[])].reverse()) {
    const manifest=await readBundle(bundle).then(bundle=>bundle.manifest,()=>undefined);
    if(!manifest || manifest.milestone!==id || manifest.task!==proof.task ||
        manifest.checkpoint!==current.checkpoint || !manifest.paths.length)continue;
    const manifestHash=hash(manifest);
    return {id,bundle,manifestHash,task:proof.task,
      retry:{task:proof.task,deferred:proof.deferred,receiptHash:proof.receiptHash,reason:proof.reason,
        candidate:{task:manifest.task,receiptHash:proof.receiptHash,source:hash(manifest.candidate),bundle,manifestHash}}};
  }
}

// Called under the campaign lock, after ordinary ready work was preflighted and
// no reservation exists. Never applies the old candidate or credits its checks.
export async function retryAtHandoff(ctx,current,directory,tree,signal,wanted) {
  if(!openCheckpoint(ctx,current,tree))return;
  const grant=catalogRevision(current);
  for(const step of Object.values(current.steps)) {
    const id=step.id;
    if(wanted && id!==wanted || !retryDue(current,step))continue;
    signal?.throwIfAborted();
    const proof=await admitted(current,directory,step,grant);
    if(!proof)continue;
    const preflight=await campaignPreflight(current,directory,[step],tree,signal);
    if(!preflight.eligible.length)continue;
    if(hash(await snapshot(current.root,{signal}))!==current.checkpoint || exhausted(current.execution??{}))
      throw new Error('Checkout or budget changed before deferred milestone retry');
    signal?.throwIfAborted();
    const candidate=await candidateLineage(current,id,proof);
    if(candidate)return {kind:'ready',milestone:id,candidate};
    const history=current.retryHistory??={}, {ref:_ref,...row}=proof;
    (history[id]??=[]).push({...row,checkpoint:current.checkpoint});
    current.milestones[id]='READY';
    await saveDurable(state(directory),current);
    return {kind:'ready',milestone:id};
  }
}
