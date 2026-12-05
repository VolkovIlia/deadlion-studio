import { basename, dirname, join } from "node:path";
import { contains } from "./coverage.mjs";
import { digest } from "./evidence.mjs";
import { optional } from "./refactor-state.mjs";

const uuid = "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}";
const taskName = new RegExp(`^${uuid}$`);
const gateName = new RegExp(`^gate-${uuid}\\.json$`);
const recordName = new RegExp(`^deferrals/${uuid}\\.json$`);
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const hash = value => digest(JSON.stringify(value));
const scoped = (step, path) => step.scope.some(entry => contains(entry,path));

function belongsToCampaign(ref, current, directory, milestone) {
  return ref?.directory === directory && ref.campaign === current.id && ref.id === milestone &&
    ref.step?.id === milestone && Number.isSafeInteger(ref.revision) && ref.revision > 0 && ref.revision <= current.revision;
}

function boundGate(gate, task, campaign) {
  const scope = gate?.receiptScope;
  // An input pause reports stableInputs=false by definition; it is still this
  // attempt's own refusal and can only authorize a fresh attempt later.
  const paused = scope?.kind === "UNAVAILABLE" && gate?.stableInputs === false &&
    gate.checks?.some(check => /Protected verification input changed:/.test(check.reason ?? ""));
  return scope?.mission === campaign && scope.task === task.id && gate.task === task.id &&
    (gate.stableInputs === true || paused) &&
    scope.baselineHash === task.baselineHash && gate.baselineHash === task.baselineHash &&
    Array.isArray(gate.paths) && same(scope.changedPaths,gate.paths) && gate.status === task.last.status &&
    gate.source === task.last.source && hash(gate) === task.last.receiptHash;
}

// Resolve only local controller-owned task and gate records, never a checkout path
// supplied in a refusal. The task's last gate identifies this attempt, not a donor.
async function attempt(current, directory, milestone, id, receipt) {
  if (!taskName.test(id) || typeof receipt !== "string") return;
  const home = join(dirname(dirname(directory)), id);
  if (!gateName.test(basename(receipt)) || receipt !== join(home, basename(receipt))) return;
  const task = await optional(join(home,"task.json")), ref = task?.refactor;
  if (!belongsToCampaign(ref,current,directory,milestone) || task.root !== current.root ||
      task.directory !== home || task.id !== id || task.last?.receipt !== receipt) return;
  const gate = await optional(receipt);
  if (boundGate(gate,task,current.id)) return {task, ref, gate};
}

export async function recordedRefusal(current,directory,id,blocker) {
  if(!blocker || current.retired?.[blocker.task]!==id || !recordName.test(blocker.record))return;
  const record=await optional(join(directory,blocker.record));
  if(record?.milestone!==id || record.task!==blocker.task || !record.reason ||
      !['inputs','tools','commands'].every(key=>same(record[key],blocker[key])))return;
  const proof=await attempt(current,directory,id,blocker.task,record.receipt);
  if(proof && ['FAIL','NOT VERIFIED','INCONCLUSIVE'].includes(proof.gate.status) &&
      record.checkpoint===proof.task.baselineHash && proof.task.receipts?.at(-1)===record.receipt)return {...proof,record};
}

export async function frozenPlan(directory, ref) {
  const plan = await optional(join(directory,"plans",ref.revision + ".json"));
  if (plan?.steps && hash(plan.steps) === ref.planHash && plan.planHash === ref.planHash &&
      same(plan.steps[ref.id], ref.step)) return plan.steps;
}

async function pinnedTree(path, identity, root) {
  const tree = await optional(path);
  if (tree?.root === root && tree.files && hash(tree) === identity) return tree;
}

export async function accepted(current, directory, dep) {
  const result = current.results[dep];
  const proof = await attempt(current,directory,dep,result.task,result.receipt);
  if (proof?.gate.status === "PASS" && proof.task.last.receiptHash === result.receiptHash &&
      proof.gate.source === result.source && same(proof.gate.paths,result.paths) &&
      same(proof.ref.step,current.steps[dep])) return proof;
}

export async function acceptedSubjectTree(current,directory,parent){
  if(!current.results[parent])return;
  const proof=await accepted(current,directory,parent);
  if(proof?.task.catalogRevision===current.checkCatalog.challenge && proof.gate.policy?.campaignGrant===proof.task.catalogRevision)
    return pinnedTree(join(directory,`checkpoint-${parent}.json`),proof.gate.source,current.root);
}

function fileHash(tree, path) {
  const content = tree.files[path]?.[1];
  if (Number.isInteger(content?.[0]) && /^[a-f0-9]{64}$/.test(content[1])) return content[1];
}

async function stableRepair(directory, proof, old, tree, path) {
  const dep = proof.ref.id, root = proof.task.root;
  if (old.ref.revision >= proof.ref.revision || !scoped(proof.ref.step,path)) return;
  const plan = await frozenPlan(directory,proof.ref);
  if (!plan?.[old.ref.id]?.depends.includes(dep)) return;
  const checkpoint = await pinnedTree(join(directory,`checkpoint-${dep}.json`),proof.gate.source,root);
  const bytes = checkpoint && fileHash(checkpoint,path);
  if (!bytes || bytes !== fileHash(tree,path)) return;
  const before = await pinnedTree(join(proof.task.directory,"baseline.json"),proof.task.baselineHash,root);
  if (!before || bytes === fileHash(before,path)) return;
  const deferred = await pinnedTree(join(old.task.directory,"baseline.json"),old.task.baselineHash,root);
  return deferred && bytes !== fileHash(deferred,path);
}

async function refusal(directory, id, blocker) {
  if (!recordName.test(blocker.record)) return;
  const record = await optional(join(directory,blocker.record));
  if (record?.task === blocker.task && record.milestone === id && typeof record.reason === "string" &&
      same(record.inputs,{}) && same(record.tools,{}) && !record.commands?.length) return record;
}

async function failedAttempt(current, directory, id, record, path) {
  const old = await attempt(current,directory,id,record.task,record.receipt);
  if (!old || !["FAIL","NOT VERIFIED"].includes(old.gate.status) || old.task.baselineHash !== record.checkpoint ||
      !old.gate.paths.includes(path) || !scoped(old.ref.step,path)) return;
  if (old.gate.checks?.some(check => check.status === old.gate.status && check.reason === record.reason) &&
      await frozenPlan(directory,old.ref)) return old;
}

// A revision may register a test-only repair for a different, already-deferred
// parent. Its own frozen-test refusal (not the reviser's rationale) must name it.
export async function deferredTestRefusal(current,directory,row,origin){
  const id=row.parent, blocker=current.blockers?.[id], [path]=current.steps[row.child].scope;
  if(!blocker || current.retired?.[blocker.task]!==id || Object.keys(blocker.inputs??{}).length ||
      Object.keys(blocker.tools??{}).length || blocker.commands?.length)return;
  const record=await refusal(directory,id,blocker);
  if(record?.reason!==path+': revision must only add new test definitions')return;
  const prior=await failedAttempt(current,directory,id,record,path);
  if(!prior)return;
  const {task,ref,gate}=prior, grant=current.checkCatalog;
  if(!task.autonomous || ref.session!==current.selection.session || ref.revision!==origin.revision ||
      ref.planHash!==origin.planHash || task.catalogRevision!==grant.challenge || gate.policy?.campaignGrant!==grant.challenge ||
      !task.receipts?.includes(record.receipt) || gate.status!=='NOT VERIFIED')return;
  const [test,artifact]=row.indices.map(i=>grant.revision.catalog[i]);
  const observed=entry=>gate.checks.find(c=>c.name==='plan: '+entry.name);
  const failed=observed(test), passed=observed(artifact);
  if(failed?.reason===record.reason && failed.status==='NOT VERIFIED' && passed?.executed && passed.status==='PASS' &&
      [test,artifact].every(entry=>gate.policy.checks.some(c=>c.campaignCatalog && c.name===entry.name && c.type===entry.type &&
        same(c.argv,entry.argv) && c.cwd===entry.cwd && same(c.scope,entry.scope) && c.requirement===entry.requirement)))
    return task;
}

// Additional proof for empty blocker records only. Waking requests a fresh
// milestone; it does not accept the old attempt or transplant any gate result.
export async function acceptedPrerequisiteChange(current, directory, id, blocker, tree) {
  if (current.retired?.[blocker.task] !== id) return;
  const step = current.steps[id], record = await refusal(directory,id,blocker);
  const separator = record?.reason.indexOf(": ") ?? -1;
  if (separator < 1) return;
  const path = record.reason.slice(0,separator);
  if (!scoped(step,path)) return;
  const candidates = step.depends.filter(dep => current.results[dep]?.paths?.includes(path));
  if (!candidates.length) return;
  const old = await failedAttempt(current,directory,id,record,path);
  if (!old) return;
  for (const dep of candidates) {
    if (old.ref.step.depends.includes(dep)) continue;
    const proof = await accepted(current,directory,dep);
    if (!proof || !await stableRepair(directory,proof,old,tree,path)) continue;
    for (const other of step.depends) if (other !== dep && !await accepted(current,directory,other)) return;
    return {paths:[path], prerequisite:dep, receiptHash:proof.task.last.receiptHash};
  }
}
