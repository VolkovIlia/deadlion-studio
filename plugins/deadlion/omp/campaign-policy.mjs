import { digest, inventory, persist, snapshot } from "./evidence.mjs";
import { baseCampaignPolicy, catalogForSteps, catalogRevision, identityPolicy, policyIdentityHash } from "./campaign-check-catalog.mjs";
import { pinnedInputs } from "./input-diff.mjs";

const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const samePolicy = (a,b) => same(identityPolicy(a), identityPolicy(b));
export function campaignPolicyHash(current) {
  if (current.interfaceApprovalHash) return digest(JSON.stringify([current.artifactPolicy,current.checkCatalog,current.interfaceApprovalHash]));
  if (current.checkCatalog) return digest(JSON.stringify([current.artifactPolicy,current.checkCatalog]));
  return current.artifactPolicy ? digest(JSON.stringify(current.artifactPolicy)) : null;
}

// Policy history is append-only. A new task may start under the original policy
// or a previously approved prefix; it may never remove or replace checks.
function pendingRevisions(task,current) {
  const history=current.artifactPolicy;
  if (!history) return [];
  let previous=history.initial;
  let offset=samePolicy(task.policy,previous)?0:-1;
  for (const [i,revision] of history.revisions.entries()) {
    if (revision.campaign!==current.id || revision.campaignBaseline!==current.baseline ||
        !samePolicy(revision.before,previous) || !Array.isArray(revision.after?.checks))
      throw new Error("Campaign artifact policy history changed");
    const prior=previous.checks??[];
    const next=revision.after.checks;
    if (!samePolicy({...revision.after,checks:prior},{...previous,checks:prior}) ||
        !samePolicy({checks:next.slice(0,prior.length)},{checks:prior}) ||
        next.length<=prior.length || next.slice(prior.length).some(check=>check.type!=="artifact"))
      throw new Error("Campaign policy revision is not additive");
    previous=revision.after;
    if (samePolicy(task.policy,previous)) offset=i+1;
  }
  if (offset<0) throw new Error("Task policy is not part of the approved campaign history");
  return history.revisions.slice(offset);
}

export function invalidatePolicyEvidence(task) {
  delete task.policyProposal;
  delete task.fullGate;
  delete task.contractEvidence;
  // Do not change the original baseline or erase prior receipt files.
  delete task.baselineReceipt;
  task.state=task.lastOperation?.status==="PENDING" ? "PENDING" : "INCOMPLETE";
  task.last={status:"NOT VERIFIED",reason:"The approved checks require fresh verification in this task"};
  for(const item of Object.values(task.semantic??{})){
    if(item.status==="FAIL")item.required=true;
    delete item.sourceHash;
  }
  delete task.semgrep;
}

export async function synchronizeCampaignPolicy(task,current,id=task.refactor?.id,tree,requireArtifacts=false) {
  const base=baseCampaignPolicy(task);
  const revisions=pendingRevisions({policy:base},current);
  const grant=catalogRevision(current);
  if (!grant && !revisions.length && !task.catalogRevision) return;
  const latest=revisions.at(-1)?.after??base;
  let final=latest;
  if (grant) {
    const selection=await taskChecks(task,current,id,tree,requireArtifacts);
    final=projectGrant(task,current,latest,selection);
    if (!revisions.length && samePolicy(final,task.policy) && task.catalogRevision===current.checkCatalog.challenge) {
      if (promoteOwner(task,current)) await persist(task);
      return;
    }
  } else if (task.catalogRevision) throw new Error("Bound campaign grant was removed");
  const observed=await inventory(task.root,final);
  validateRevisedInputs(task,revisions,observed);
  if (grant) recordGrant(task,current,latest,final);
  task.policy=final;
  task.tools={...observed,integration:task.tools.integration};
  task.policySource="operator-approved campaign additions";
  const seen=new Set((task.policyRevisions??[]).map(row=>row.challenge));
  task.policyRevisions=[...task.policyRevisions??[],...revisions.filter(row=>!seen.has(row.challenge))];
  invalidatePolicyEvidence(task);
  await persist(task);
}

// A parked approval cannot adopt a newly added check or an obsolete grant.
export async function matchesBoundPolicy(task,current,signal) {
  if (!task.catalogRevision || task.catalogRevision!==current.checkCatalog?.challenge ||
      task.catalogBindings!==current.checkCatalog.bindingHash) return false;
  catalogRevision(current);
  const base=baseCampaignPolicy(task);
  if (pendingRevisions({policy:base},current).length) return false;
  const selected=await taskChecks(task,current,task.refactor.id,await snapshot(task.root,{signal}));
  return !selected.missing.length && samePolicy(projectGrant(task,current,base,selected),task.policy);
}

async function taskChecks(task,current,id,tree,requireArtifacts) {
  const steps=id ? [current.steps[id]] : task.refactorFinal ? Object.values(current.steps) : [];
  return catalogForSteps(current,steps,tree??await snapshot(task.root),requireArtifacts,Boolean(task.refactorFinal));
}

export async function observeCampaignPolicy(task,current,observed) {
  const revisions=pendingRevisions(task,current);
  if (!revisions.length) return {policy:task.policy,observed};
  const policy=revisions.at(-1).after;
  observed=await inventory(task.root,policy);
  validateRevisedInputs(task,revisions,observed);
  return {policy,observed};
}

function projectGrant(task,current,base,{checks,missing}) {
  const approved=current.artifactPolicy?.revisions.at(-1)?.after;
  if (approved ? !same(identityPolicy(base),identityPolicy(approved)) : policyIdentityHash(base)!==current.checkCatalog.revision.policyHash)
    throw new Error("Campaign base policy differs from the catalog grant");
  if (missing.length) throw new Error(missing.map(row=>row.reason).join("; "));
  if (task.catalogRevision) {
    const previous=task.policy.checks?.filter(c=>c.campaignCatalog)??[];
    if (task.catalogRevision!==current.checkCatalog.challenge || !sameCatalogSelection(task,previous,checks) ||
        digest(JSON.stringify(previous))!==task.catalogSelection)
      throw new Error("Bound campaign catalog selection changed");
  }
  return {...base,...(checks.length && {checks:[...base.checks??[],...checks]}),
    campaignGrant:current.checkCatalog.challenge,campaignBindings:current.checkCatalog.bindingHash};
}

function sameCatalogSelection(task,previous,checks) {
  if (previous.length>checks.length) return false;
  return previous.every((entry,index)=>{
    const selected=checks[index];
    if (same(entry,selected)) return true;
    // The selector has verified the same declared check, scope and executable.
    // A derived isolation profile can be attached to an older binding.
    const compatible={...selected};
    if (!Object.hasOwn(entry,"contractsCapsule")) delete compatible.contractsCapsule;
    if (task.refactorFinal && !Object.hasOwn(entry,"codegenPython")) delete compatible.codegenPython;
    return same(entry,compatible);
  });
}

function promoteOwner(task,current) {
  if (task.autonomous || current.selection?.kind!=="run" || !task.refactor?.session ||
      task.refactor.session!==current.selection.session) return false;
  task.autonomous=true;
  return true;
}

function recordGrant(task,current,base,final) {
  task.catalogHadChecks=Object.hasOwn(base,"checks");
  task.catalogRevision=current.checkCatalog.challenge;
  task.catalogBindings=current.checkCatalog.bindingHash;
  task.catalogSelection=digest(JSON.stringify(final.checks?.filter(c=>c.campaignCatalog)??[]));
  promoteOwner(task,current);
}

function validateRevisedInputs(task,revisions,observed) {
  const old=task.tools;
  if (!same(pinnedInputs(old).tools,pinnedInputs(observed).tools) || old.core!==observed.core)
    throw new Error("Requalify existing verifier inputs before applying campaign policy");
  for (const [path,value] of Object.entries(old.inputs??{}))
    if (!same(value,observed.inputs?.[path]))
      throw new Error("Existing approved input changed: "+path);
  for (const revision of revisions) {
    validateArtifactRevision(task,revision,observed);
  }
}

function validateArtifactRevision(task,revision,observed) {
    for (const [path,value] of Object.entries(revision.afterTools.inputs??{})) {
      if (!same(value,revision.beforeTools.inputs?.[path]) && !same(value,observed.inputs?.[path]))
        throw new Error("Approved campaign artifact input changed: "+path);
    }
    const beforeCount=revision.before.checks?.length??0;
    for (const check of revision.after.checks.slice(beforeCount)) {
      const row=revision.afterTools.approvedCommands?.find(command=>
        command.command===check.argv[0] && command.cwd===task.root+(check.cwd&&check.cwd!=="."?"/"+check.cwd:""));
      if (!row?.path || !same(revision.afterTools.inputs?.[row.path],observed.inputs?.[row.path]))
        throw new Error("Approved campaign artifact executable changed: "+check.name);
    }
}
