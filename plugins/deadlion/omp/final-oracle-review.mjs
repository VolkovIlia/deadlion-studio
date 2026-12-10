import {join} from 'node:path';
import {digest,read,snapshot} from './evidence.mjs';
import {saveDurable} from './candidate-bundle.mjs';
import {optional,reservation,state,withCampaignLock} from './refactor-state.mjs';
import {scopeList} from './coverage.mjs';

const hash=value=>digest(JSON.stringify(value));
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);

function predecessor(current,stage,parent) {
  const pending=[...current.steps[stage]?.depends??[]], seen=new Set();
  while(pending.length){
    const id=pending.pop();
    if(id===parent)return true;
    if(seen.has(id))continue;
    seen.add(id);
    pending.push(...current.steps[id]?.depends??[]);
  }
  return false;
}

async function accepted(current,directory,id,path){
  const record=current.results[id];
  if(!record)throw new Error('Select an accepted milestone');
  const report=await read(record.receipt);
  const tree=await read(join(directory,'checkpoint-'+id+'.json'));
  if(report.status!=='PASS' || report.stableInputs!==true || hash(report)!==record.receiptHash ||
      report.task!==record.task || report.source!==record.source || report.receiptScope?.mission!==current.id ||
      hash(tree)!==record.source || !tree.files[path]?.[1])
    throw new Error('Accepted pytest snapshot or receipt changed: '+id);
  return {report,record,identity:tree.files[path][1]};
}

const moduleNode=(path,node)=>typeof node==='string' && node.startsWith(path+'::');
function selector(checks,path,argv){
  return checks.filter(check=>check.status==='PASS' && check.executed && !check.reusedEvidence &&
    check.coverage?.type==='functional' && check.coverage.argv?.slice(1,3).join(' ')==='-m pytest' &&
    check.coverage.argv.includes(path) && (!argv || equal(check.coverage.argv,argv)) &&
    check.coverage.execution?.source==='pytest phase report' && check.coverage.execution.incomplete===false);
}

async function proposal(current,directory,{milestone,id,path,components,reason}){
  if(!scopeList([path]) || !path.endsWith('.py') || !current.steps[id]?.scope.includes(path) ||
      !predecessor(current,id,milestone))
    throw new Error('Select an accepted descendant that owns the exact pytest module');
  const first=await accepted(current,directory,milestone,path);
  const later=await accepted(current,directory,id,path);
  if(!later.record.paths.includes(path) || equal(first.identity,later.identity))
    throw new Error('The descendant must have accepted new bytes for this oracle');
  const checks=selector(first.report.checks,path);
  if(checks.length!==1)throw new Error('Expected one previously accepted whole-module pytest check');
  const [check]=checks;
  const successors=selector(later.report.checks,path,check.coverage.argv);
  if(successors.length!==1)throw new Error('Expected the same selector to have passed in the descendant');
  const [successor]=successors;
  const before=check.coverage.execution.passedNames.filter(node=>moduleNode(path,node));
  const after=successor.coverage.execution.passedNames.filter(node=>moduleNode(path,node));
  const removed=before.filter(node=>!after.includes(node)).sort();
  const evidence={milestone,descendant:id,path,check:check.name,successor:successor.name,
    before:first.identity,after:later.identity,source:first.record.source,descendantSource:later.record.source,
    originalReceipt:first.record.receipt,successorReceipt:later.record.receipt,removed,beforeNodes:before,afterNodes:after,
    priorNegativeNodes:check.testRevision?.red?.nodes??[],migration:current.steps[id].change};
  if(!components || !reason?.trim())return {status:'REVIEW',...evidence};
  const replacements=JSON.parse(components);
  if(!replacements || Array.isArray(replacements) ||
      !equal(Object.keys(replacements).sort(),removed) ||
      removed.some(node=>!Array.isArray(replacements[node]) || !replacements[node].length ||
        replacements[node].some(replacement=>!after.includes(replacement))))
    throw new Error('Map every retired node to exact nodes that passed the same descendant selector');
  if(evidence.priorNegativeNodes.some(node=>removed.includes(node) &&
      !replacements[node].every(replacement=>successor.testRevision?.red?.nodes.includes(replacement))))
    throw new Error('A replacement for a proven negative control needs its own accepted negative control');
  return {...evidence,replacements,reason:reason.trim(),checkpoint:current.checkpoint,revision:current.revision};
}

export function finalOracleReviewHash(current){
  const data=current.finalOracleReviews;
  if(!data)return undefined;
  if(data.hash!==hash(data.entries) ||
      data.entries.some(row=>row.challenge!==hash(row.proposal)))throw new Error('Final oracle review evidence changed');
  return data.hash;
}

export async function reviewFinalOracle(ctx,task,args,signal){
  if(!task?.refactorFinal)throw new Error('Select the final comparison before reviewing an oracle migration');
  const directory=task.refactorFinal;
  return withCampaignLock(directory,async()=>{
    const current=await read(state(directory));
    if(current.status!=='ACTIVE' || current.id!==task.missionId ||
        current.selection?.session!==ctx.sessionManager?.getSessionId() || await optional(reservation(directory)) ||
        current.checkpoint!==task.finalCheckpoint || hash(await snapshot(current.root,{signal}))!==current.checkpoint)
      throw new Error('Select the owning session at the accepted final checkpoint');
    finalOracleReviewHash(current);
    const reviewed=await proposal(current,directory,args);
    if(reviewed.status)return reviewed;
    const challenge=hash(reviewed);
    if(args.approval!==challenge)return {status:'PROPOSAL',challenge,...reviewed,
      next:'Review the retired tests, mapped replacements and accepted receipts. Resubmit with this exact approval value.'};
    const entries=current.finalOracleReviews?.entries??[];
    const existing=entries.find(row=>row.proposal.check===reviewed.check &&
      row.proposal.path===reviewed.path && row.proposal.descendant===reviewed.descendant);
    if(existing?.challenge===challenge)return {status:'ALREADY REGISTERED',challenge};
    if(existing)throw new Error('This transition already has a different reviewed oracle migration');
    const next=[...entries,{challenge,proposal:reviewed}];
    current.finalOracleReviews={entries:next,hash:hash(next)};
    await saveDurable(state(directory),current);
    return {status:'REGISTERED',challenge};
  });
}
