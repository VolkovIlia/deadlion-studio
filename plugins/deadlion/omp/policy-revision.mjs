import { digest, inventory, persist, read, snapshot, validatePolicy } from "./evidence.mjs";
import { pinnedInputs } from "./input-diff.mjs";
import { verifyToolInputs } from "./gate.mjs";
import { join } from "node:path";
import { optional, ownerAlive, reservation, state, withCampaignLock } from "./refactor-state.mjs";
import { saveDurable } from "./candidate-bundle.mjs";
import { campaignPolicyHash, invalidatePolicyEvidence, synchronizeCampaignPolicy } from "./campaign-policy.mjs";
import { baseCampaignPolicy } from "./campaign-check-catalog.mjs";

const modes = ["Standard", "Performance", "Research", "Evolution"];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Only additive artifact checks; not a general permission or policy editor.
export function additivePolicy(task, additions, files) {
  if (!Array.isArray(additions) || !additions.length ||
      additions.some(check => check?.type !== "artifact"))
    throw new Error("Provide a nonempty JSON array of artifact checks");
  for (const check of additions) {
    if (check.campaignCatalog || check.catalogInputs || Object.hasOwn(check,'interfaceWitness')) throw new Error("Campaign check bindings cannot be authored as artifact revisions");
    if (!Array.isArray(check.scope) || check.scope.some(path => !Object.hasOwn(files, path) || files[path]?.[1] == null))
      throw new Error("Additional artifact checks require exact existing artifact paths");
  }
  const policy = { ...task.policy, checks: [...task.policy.checks ?? [], ...additions] };
  validatePolicy(policy, modes, files);
  return policy;
}

export function policyChallenge(task, proposal) {
  return digest(JSON.stringify({ task: task.id, baseline: task.baselineHash,
    before: task.policy, proposal }));
}

function requirePinnedCommands(policy, observed, count) {
  // All new executable commands must resolve during proposal and approval.
  // Never authorize an absent program that can later be supplied by the agent.
  const commands = (observed.approvedCommands ?? []).slice(-count);
  if (commands.length !== count || commands.some((item, index) =>
      item.command !== policy.checks.at(-count + index).argv[0] || !item.path ||
      !Object.hasOwn(observed.inputs ?? {}, item.path)))
    throw new Error("Every additional artifact command must be installed and pinned");
}

function ensureExistingInputs(before, after) {
  for (const [path, value] of Object.entries(before.inputs ?? {}))
    if (!same(value, after.inputs?.[path])) throw new Error("Existing approved input changed: " + path);
  if (!same(pinnedInputs(before).tools, pinnedInputs(after).tools) ||
      before.core !== after.core || before.integration !== after.integration)
    throw new Error("Verifier/toolchain changed; requalify before approving checks");
}

export async function reviseArtifactPolicy(task, value, ctx) {
  if (!task) throw new Error("An existing task is required");
  const directory=task.refactor?.directory??task.refactorFinal;
  if (!directory) return revise(task,value);
  return withCampaignLock(directory,async()=>{
    const current=await read(state(directory));
    const active=await optional(reservation(directory));
    if (current.status!=="ACTIVE" || current.id!==(task.refactor?.campaign??task.missionId) ||
        current.root!==task.root || current.pendingRestore || await ownerAlive(active?.owner))
      throw new Error("Stop the active campaign before approving additional checks");
    if (task.refactor ? active?.task!==task.id || active.session!==ctx?.sessionManager?.getSessionId() ||
        task.refactor.planHash!==current.planHash || task.baselineHash!==current.checkpoint :
        active || task.finalPlanHash!==current.planHash || task.baselineHash!==current.baseline ||
        (await read(join(directory,"global.json"))).baselineTask!==task.directory)
      throw new Error("Campaign task or checkpoint identity changed");
    await synchronizeCampaignPolicy(task,current);
    return revise(task,value,{directory,current});
  });
}

async function revise(task, value, campaign) {
  const [action] = value.split(/\s+/, 1);
  const arg = value.slice(action.length).trim();
  const previous = await verifyToolInputs(task, {});
  const tree = await snapshot(task.cwd);
  const source = digest(JSON.stringify(tree));
  const binding=campaign?{id:campaign.current.id,baseline:campaign.current.baseline,
    checkpoint:campaign.current.checkpoint,planHash:campaign.current.planHash,
    history:campaignPolicyHash(campaign.current)}:undefined;
  if (action === "propose") {
    const additions = JSON.parse(arg);
    const policy = additivePolicy(task, additions, tree.files);
    const observed = await inventory(task.root, policy);
    ensureExistingInputs(previous, observed);
    requirePinnedCommands(policy, observed, additions.length);
    const proposal = { additions, source, tools: observed, ...(binding&&{campaign:binding}) };
    task.policyProposal = proposal;
    await persist(task);
    return JSON.stringify({ additions, source, tools: observed, challenge: policyChallenge(task, proposal) });
  }
  if (action !== "approve") throw new Error("Use policy propose <JSON array> or policy approve <challenge>");
  const proposal = task.policyProposal;
  if (!proposal || arg !== policyChallenge(task, proposal) || proposal.source !== source ||
      !same(proposal.campaign,binding))
    throw new Error("Policy proposal is missing or stale");
  const policy = additivePolicy(task, proposal.additions, tree.files);
  const observed = await inventory(task.root, policy);
  ensureExistingInputs(previous, observed);
  requirePinnedCommands(policy, observed, proposal.additions.length);
  if (!same(observed, proposal.tools)) throw new Error("Proposed verification inputs changed");
  if (digest(JSON.stringify(await snapshot(task.cwd))) !== source) throw new Error("Checkout changed during approval");
  const revision = {
    before:baseCampaignPolicy(task),after:baseCampaignPolicy(task,policy),beforeTools:previous,afterTools:observed,
    challenge:arg,at:Date.now(),baseline:task.baselineHash,
    previousReceipt:task.last?.receipt,previousReceiptHash:task.last?.receiptHash,
    ...(binding&&{campaign:binding.id,campaignBaseline:binding.baseline,
      checkpoint:binding.checkpoint,planHash:binding.planHash,source})
  };
  if (campaign) await appendArtifactRevision(campaign,revision,proposal.additions);
  task.policyRevisions=[...task.policyRevisions??[],revision];
  task.policy=policy;
  task.tools=observed;
  task.policySource=campaign?"operator-approved campaign additions":"operator-approved additions";
  invalidatePolicyEvidence(task);
  await persist(task);
  return "Artifact checks approved for existing task " + task.id;
}

async function appendArtifactRevision({current,directory},revision,additions) {
  const catalog=[...current.checkCatalog?.revision.catalog??[],...current.checkCatalog?.bindings??[]];
  if (additions.some(check=>catalog.some(c=>c.name===check.name)))
    throw new Error("Additional check conflicts with the approved campaign catalog");
  const history=current.artifactPolicy??{initial:revision.before,revisions:[]};
  current.artifactPolicy={...history,revisions:[...history.revisions,revision]};
  // Activation replays this authoritative addition if the subsequent task save is interrupted.
  await saveDurable(state(directory),current);
}
