import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {digest,inventory,read,snapshot} from './evidence.mjs';
import {attachPrerequisiteApproval,catalogForSteps,changedOriginalProtectedInput,prerequisiteProposal,previewScopedReplacement} from './campaign-check-catalog.mjs';
import {attachInterfaceApproval,interfaceProposal} from './interface-witness.mjs';
import {planSource} from './refactor-plan.mjs';
import {saveDurable} from './candidate-bundle.mjs';
import {readyMilestones,state} from './refactor-state.mjs';
import {campaignPreflight} from './mission-preflight.mjs';
import {nestedCandidates} from './catalog-prerequisites.mjs';

const hash=value=>digest(JSON.stringify(value));
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);

export async function checkedTree(current,dir,task,signal){
  const global=await read(join(dir,'global.json'));
  if(hash(global.baseline)!==current.baseline || global.source!==current.baseline)throw new Error('Original campaign baseline changed');
  if(task.policyFile && digest(await readFile(task.policyFile))!==task.policyHash)throw new Error('Original operator policy changed');
  const tools=await inventory(current.root,task.policy,{signal});
  const changedProtected=changedOriginalProtectedInput(task,tools);
  if(changedProtected)throw new Error('Original protected input changed: '+changedProtected);
  const plan=await planSource(current.root,current.path);
  if(plan.text!==current.text || plan.planHash!==current.planHash || hash(current.steps)!==current.planHash)
    throw new Error('Registered plan changed');
  const tree=await snapshot(current.root,{signal});
  if(hash(tree)!==current.checkpoint)throw new Error('Restore the registered checkpoint before reviewing campaign checks');
  return tree;
}

// A component witness reuses the granted checks; only their consumer mapping is
// new. That needs no host-permission question, unlike a new command or scope.
export function selfAuthorizedChecks(current,checks){
  const entries=[...(current.checkCatalog?.revision.catalog??[]),...(current.checkCatalog?.bindings??[])];
  return checks.length>0 && checks.every(check=>entries.some(entry=>entry.name===check.name &&
    entry.type===check.type && same(entry.argv,check.argv) && same(entry.scope,check.scope)));
}

// Stage both amendments in memory; no authority or result is persisted during preview.
async function review(current,tree,prerequisites,request){
  const next={...current,checkCatalog:{...current.checkCatalog}};
  const stages=new Set(prerequisites.rows.map(r=>r.child));
  if(stages.size)attachPrerequisiteApproval(next,prerequisites,prerequisites.challenge);
  let witness;
  if(request){
    witness=await interfaceProposal(next,tree,request);
    attachInterfaceApproval(next,witness,witness.challenge);
    stages.add(request.milestone);
  }
  const {missing,checks}=await catalogForSteps(next,[...stages].map(id=>current.steps[id]),tree,true);
  if(missing.length)throw new Error(missing.map(row=>row.reason).join('; '));
  const challenge=hash({prerequisites:prerequisites.challenge,'interface':witness?.challenge,checks});
  return {next,challenge,rows:prerequisites.rows,checks,witness,selfAuthorized:selfAuthorizedChecks(current,checks)};
}

function unavailablePrerequisites(current){
  const grant=current.checkCatalog, approved=new Set((grant.prerequisites??[]).flatMap(p=>p.rows.map(r=>r.child)));
  const ready=readyMilestones(current), nested=new Map(nestedCandidates(current,grant.revision,ready).map(r=>[r.child,r.parent]));
  return ready.filter(s=>!Object.hasOwn(grant.revision.declarations,s.id) && !approved.has(s.id))
    .map(s=>nested.has(s.id) ? `${s.id}: continue the owning run at the clean checkpoint to authenticate ${nested.get(s.id)}'s refusal and inherit its entire original group; no review digest is required.` :
      `${s.id}: no complete original pinned check group matches this prerequisite's parent, scope and Verify: ${s.verify}`);
}

async function existingDelegation(current,dir,tree,signal){
  const ready=readyMilestones(current);
  const proof=await campaignPreflight(current,dir,ready,tree,signal);
  const identity={campaign:current.id,revision:current.revision};
  if(proof.missing.length)return {...identity,status:'NOT VERIFIED',missing:proof.missing,eligible:proof.eligible.map(s=>s.id),
    next:'Continue eligible work. For remaining scopes, review the reported pinned inputs and obligations; do not substitute a command.'};
  if(!ready.length && Object.keys(current.steps).some(id=>!current.results[id]))return {...identity,status:'NOT VERIFIED',
    next:'No milestone is ready. Inspect /deadlion refactor status for deferred work or unmet dependencies.'};
  return {...identity,status:'ALREADY DELEGATED',eligible:proof.eligible.map(s=>s.id),
    next:'Continue the owning run; fresh verification is required.'};
}

async function savedRequest(pending,approval){
  if(!/^[a-f0-9]{64}$/.test(approval))throw new Error('Expected a reviewed campaign check digest');
  const saved=await read(pending).catch(e=>{if(e.code!=='ENOENT')throw e;});
  if(saved?.challenge!==approval)throw new Error('Campaign check review is missing or stale; preview the current selections');
  return saved.request;
}

async function inspect(current,dir,task,prerequisites,{approval,request},signal){
  const tree=await checkedTree(current,dir,task,signal);
  if(request?.node)return previewScopedReplacement(current,task,request,tree);
  if(request || prerequisites.rows.length)return review(current,tree,prerequisites,request);
  if(approval)throw new Error('Campaign check review is stale');
  return existingDelegation(current,dir,tree,signal);
}

// Called only under the campaign lock after validating owner, reservation and remaining budget.
export async function reviewDelegation(current,dir,task,{approval,request},signal){
  if(!['run','campaign'].includes(current.selection?.kind))throw new Error('A delegated campaign owner is required');
  const pending=join(dir,'check-review.json');
  if(approval)request=await savedRequest(pending,approval);
  const prerequisites=prerequisiteProposal(current);
  if(!approval && !request && !prerequisites.rows.length){
    const missing=unavailablePrerequisites(current);
    if(missing.length)return {campaign:current.id,revision:current.revision,status:'NOT VERIFIED',missing,
      next:'Follow the milestone-specific guidance. No partial grant was issued; unsupported verifiers require independent operator approval.'};
  }
  let proposed;
  try {
    proposed=await inspect(current,dir,task,prerequisites,{approval,request},signal);
  } catch(error){
    if(approval || signal?.aborted || request)throw error;
    return {campaign:current.id,revision:current.revision,status:'NOT VERIFIED',reason:error.message,
      next:'Restore the registered checkout, approved executable and script inputs, then preview again. No checks were authorized.'};
  }
  if(proposed.status)return proposed;
  if(!approval){
    await saveDurable(pending,{challenge:proposed.challenge,request});
    return {status:'PROPOSAL',campaign:current.id,revision:current.revision,checkpoint:current.checkpoint,
      prerequisites:proposed.rows.map(({child,parent})=>({child,parent})),checks:proposed.checks,
      ...(proposed.replacement ? {replacement:proposed.replacement} : {interface:request,witnesses:proposed.witness?.revision.members}),
      selfAuthorized:proposed.selfAuthorized===true,
      challenge:proposed.challenge,next:'/deadlion refactor automate '+proposed.challenge};
  }
  if(proposed.challenge!==approval || hash(await snapshot(current.root,{signal}))!==current.checkpoint)
    throw new Error('Stale campaign check review; no changes written');
  signal?.throwIfAborted();
  await saveDurable(state(dir),proposed.next);
  return {campaign:current.id,directory:dir,revision:current.revision,status:'DELEGATED',
    ...(proposed.replacement && {replacement:proposed.replacement}),next:'Continue. Fresh verification is required.'};
}
