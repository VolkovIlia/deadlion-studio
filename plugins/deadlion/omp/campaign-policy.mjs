import { digest, inventory, persist } from "./evidence.mjs";
import { pinnedInputs } from "./input-diff.mjs";

const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
export function campaignPolicyHash(current) {
  return current.artifactPolicy ? digest(JSON.stringify(current.artifactPolicy)) : null;
}

// Policy history is append-only. A new task may start under the original policy
// or a previously approved prefix; it may never remove or replace checks.
function pendingRevisions(task,current) {
  const history=current.artifactPolicy;
  if (!history) return [];
  let previous=history.initial;
  let offset=same(task.policy,previous)?0:-1;
  for (const [i,revision] of history.revisions.entries()) {
    if (revision.campaign!==current.id || revision.campaignBaseline!==current.baseline ||
        !same(revision.before,previous) || !Array.isArray(revision.after?.checks))
      throw new Error("Campaign artifact policy history changed");
    const prior=previous.checks??[];
    const next=revision.after.checks;
    if (!same({...revision.after,checks:prior},{...previous,checks:prior}) ||
        !same(next.slice(0,prior.length),prior) ||
        next.length<=prior.length || next.slice(prior.length).some(check=>check.type!=="artifact"))
      throw new Error("Campaign policy revision is not additive");
    previous=revision.after;
    if (same(task.policy,previous)) offset=i+1;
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
  task.state="INCOMPLETE";
  task.last={status:"NOT VERIFIED",reason:"New artifact checks require verification in this same task"};
  for(const item of Object.values(task.semantic??{})){
    if(item.status==="FAIL")item.required=true;
    delete item.sourceHash;
  }
  delete task.semgrep;
}

export async function synchronizeCampaignPolicy(task,current) {
  const revisions=pendingRevisions(task,current);
  if (!revisions.length) return;
  const final=revisions.at(-1).after;
  const observed=await inventory(task.root,final);
  const old=task.tools;
  if (!same(pinnedInputs(old).tools,pinnedInputs(observed).tools) || old.core!==observed.core)
    throw new Error("Requalify existing verifier inputs before applying campaign policy");
  for (const [path,value] of Object.entries(old.inputs??{}))
    if (!same(value,observed.inputs?.[path]))
      throw new Error("Existing approved input changed: "+path);
  for (const revision of revisions) {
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
  task.policy=final;
  task.tools={...observed,integration:old.integration};
  task.policySource="operator-approved campaign additions";
  const seen=new Set((task.policyRevisions??[]).map(row=>row.challenge));
  task.policyRevisions=[...task.policyRevisions??[],...revisions.filter(row=>!seen.has(row.challenge))];
  invalidatePolicyEvidence(task);
  await persist(task);
}
