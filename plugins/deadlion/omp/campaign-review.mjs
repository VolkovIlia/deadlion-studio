import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {digest,inventory,read,snapshot} from './evidence.mjs';
import {attachPrerequisiteApproval,catalogForSteps,prerequisiteProposal} from './campaign-check-catalog.mjs';
import {attachInterfaceApproval,interfaceProposal} from './interface-witness.mjs';
import {planSource} from './refactor-plan.mjs';
import {saveDurable} from './candidate-bundle.mjs';
import {state} from './refactor-state.mjs';

const hash=value=>digest(JSON.stringify(value));
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);

export async function checkedTree(current,dir,task,signal){
  const global=await read(join(dir,'global.json'));
  if(hash(global.baseline)!==current.baseline || global.source!==current.baseline)throw new Error('Original campaign baseline changed');
  if(task.policyFile && digest(await readFile(task.policyFile))!==task.policyHash)throw new Error('Original operator policy changed');
  const tools=await inventory(current.root,task.policy,{signal});
  for(const p of task.tools.protected??[])if(!same(task.tools.inputs[p],tools.inputs[p]))throw new Error('Original protected input changed: '+p);
  const plan=await planSource(current.root,current.path);
  if(plan.text!==current.text || plan.planHash!==current.planHash || hash(current.steps)!==current.planHash)
    throw new Error('Registered plan changed');
  const tree=await snapshot(current.root,{signal});
  if(hash(tree)!==current.checkpoint)throw new Error('Restore the registered checkpoint before reviewing campaign checks');
  return tree;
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
  const challenge=hash({prerequisites:prerequisites.challenge,interface:witness?.challenge,checks});
  return {next,challenge,rows:prerequisites.rows,checks,witness};
}

// Called only under the campaign lock after validating owner, reservation and remaining budget.
export async function reviewDelegation(current,dir,task,{approval,request},signal){
  if(!['run','campaign'].includes(current.selection?.kind))throw new Error('A delegated campaign owner is required');
  const pending=join(dir,'check-review.json');
  if(approval){
    if(!/^[a-f0-9]{64}$/.test(approval))throw new Error('Expected a reviewed campaign check digest');
    const saved=await read(pending).catch(e=>{if(e.code!=='ENOENT')throw e;});
    if(saved?.challenge!==approval)throw new Error('Campaign check review is missing or stale; preview the current selections');
    request=saved.request;
  }
  const prerequisites=prerequisiteProposal(current);
  if(!request && !prerequisites.rows.length){
    if(approval)throw new Error('Campaign check review is stale');
    return {campaign:current.id,revision:current.revision,status:'ALREADY DELEGATED',next:'Continue.'};
  }
  const tree=await checkedTree(current,dir,task,signal);
  const proposed=await review(current,tree,prerequisites,request);
  if(!approval){
    await saveDurable(pending,{challenge:proposed.challenge,request});
    return {status:'PROPOSAL',campaign:current.id,revision:current.revision,checkpoint:current.checkpoint,
      prerequisites:proposed.rows.map(({child,parent})=>({child,parent})),interface:request,checks:proposed.checks,
      witnesses:proposed.witness?.revision.members,
      challenge:proposed.challenge,next:'/deadlion refactor automate '+proposed.challenge};
  }
  if(proposed.challenge!==approval || hash(await snapshot(current.root,{signal}))!==current.checkpoint)
    throw new Error('Stale campaign check review; no changes written');
  signal?.throwIfAborted();
  await saveDurable(state(dir),proposed.next);
  return {campaign:current.id,directory:dir,revision:current.revision,status:'DELEGATED',next:'Continue. Fresh verification is required.'};
}
