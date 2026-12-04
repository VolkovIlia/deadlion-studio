import { join } from 'node:path';
import { areaClassifier, contains, requiresCoverage, scopeList, verificationMetadata } from './coverage.mjs';
import { digest, read } from './evidence.mjs';
import { declaration } from './catalog-prerequisites.mjs';
import { pytestNodeFile } from './catalog-invariants.mjs';
import { scopedBaselineTest } from './campaign-bootstrap.mjs';
import { readyMilestones } from './refactor-state.mjs';

const hash=value=>digest(JSON.stringify(value));
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);

// Only a host suite alias can be explicitly replaced. Never translate shell,
// production operations or a multi-command Verify into a successful test.
export function replaceableSuite(step){
  if(step.scope.length!==1 || step.scope[0]==='.')return false;
  const command=step.verify.trim().split(/\s+/);
  if(same(command,['npm','test']) || same(command,['make','test']))return true;
  const [runner,option,component,target]=command;
  return command.length===4 && target==='test' && scopeList([component]) && contains(component,step.scope[0]) &&
    (runner==='make' && option==='-C' || runner==='npm' && option==='--prefix');
}

function namedCheck({milestone,originalVerify,path,node}){
  return {name:`${milestone} reviewed pytest (${originalVerify} NOT RUN)`,type:'invariant',milestones:[milestone],
    cwd:'.',scope:[path],argv:['python3','-m','pytest','-v',node],invariants:[node]};
}

function sameGrant(current,context){
  const {revision,challenge}=current.checkCatalog;
  return context.campaign===current.id && context.root===current.root && context.baseline===current.baseline &&
    context.grant===challenge && revision.refusals?.[context.milestone] &&
    revision.declarations[context.milestone]===context.declaration;
}

export function replacementRecords(current){
  const grant=current.checkCatalog, records=new Map();
  let previous;
  for(const row of grant?.replacements??[]){
    const {context,entry,pin,challenge}=row, id=context.milestone;
    if(context.parent!==previous || !sameGrant(current,context) || records.has(id) ||
      !same(entry,namedCheck(context)) || !same(Object.keys(pin.files),[pytestNodeFile(context.node)]) ||
      challenge!==hash({context,entry,pin}))
      throw new Error('Reviewed scoped replacement history changed');
    records.set(id,row);
    previous=challenge;
  }
  if(previous!==grant?.replacementHash)throw new Error('Reviewed scoped replacement fingerprint changed');
  return records;
}

function replacementStep(current,task,request){
  const {milestone,path}=request, grant=current.checkCatalog, step=current.steps[milestone];
  if(task.policyFile || task.policy.setupIssue || !step || !grant.revision.refusals?.[milestone] ||
    !readyMilestones(current).some(s=>s.id===milestone) || replacementRecords(current).has(milestone) ||
    grant.revision.declarations[milestone]!==declaration(step))throw new Error('No unamended refused original stage under the implicit campaign grant');
  if(!replaceableSuite(step) || !same(step.scope,[path]))throw new Error('Only an original single-file host test suite can receive a scoped replacement');
  if([...(task.policy.protectedPaths??[]),...(task.policy.verificationInputs??[])].some(p=>contains(p,path)))
    throw new Error('Cannot replace protected verification scope');
  return step;
}

async function replacementEntry(current,task,request,tree,pinEntry){
  const step=replacementStep(current,task,request), {milestone,path,node}=request, file=pytestNodeFile(node);
  const original=await read(join(task.directory,'baseline.json'));
  if(hash(original)!==current.baseline)throw new Error('Original campaign baseline changed');
  const row=areaClassifier(Object.keys(original.files))(path);
  if(!file || file===path || !scopedBaselineTest(original.files,path,file) || !requiresCoverage(row) || row.interface ||
    verificationMetadata(path) || !original.files[path]?.[0]?.length ||
    (original.files[path][1]?.[0]&0o170000)!==0o100000 || (tree.files[path]?.[1]?.[0]&0o170000)!==0o100000)
    throw new Error('Provide an original test node and concrete source file within the same component');
  const entry=namedCheck({milestone,path,node,originalVerify:step.verify});
  const pin=await pinEntry(entry);
  if(!same(pin.files[file],original.files[file][1]))throw new Error('The selected test differs from the original baseline');
  return {entry,pin,step};
}

export async function reviewReplacement(current,task,request,tree,pinEntry){
  const {entry,pin,step}=await replacementEntry(current,task,request,tree,pinEntry);
  const grant=current.checkCatalog, parent=grant.replacementHash;
  if([...grant.revision.reservedNames,...grant.revision.catalog.map(c=>c.name),...(grant.bindings??[]).map(c=>c.name),
      ...(current.artifactPolicy?.revisions.at(-1)?.after.checks??[]).map(c=>c.name)].includes(entry.name))throw new Error('Replacement check name is already reserved');
  const context={campaign:current.id,root:current.root,baseline:current.baseline,grant:grant.challenge,parent,
    milestone:step.id,declaration:declaration(step),plan:current.planHash,revision:current.revision,checkpoint:current.checkpoint,
    path:request.path,node:request.node,originalVerify:step.verify,
    policy:hash([grant,current.artifactPolicy,current.interfaceApprovalHash])};
  const challenge=hash({context,entry,pin});
  const next={...current,checkCatalog:{...grant,replacementHash:challenge,replacements:[...grant.replacements??[],{context,entry,pin,challenge}]}};
  return {next,challenge,rows:[],checks:[entry],replacement:{milestone:step.id,path:request.path,node:request.node,
    originalVerify:step.verify,originalStatus:'NOT RUN',decision:'Replace this stage’s host suite only for the named file with this offline pytest node. No host execution or wider coverage is authorized. Fresh PASS required.'}};
}
