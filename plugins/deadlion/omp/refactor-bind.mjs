import { cp, rm } from "node:fs/promises";
import { join } from "node:path";
import { contains } from "./coverage.mjs";
import { changes, digest, openTask, read, save, snapshot } from "./evidence.mjs";
import { assertCampaignSelection, campaignWorkspace, checkpoint, optional, readyMilestones,
  reservation, state, withCampaignLock } from "./refactor-state.mjs";
import { captureStructure, ensureStructuralBudget } from "./refactor-metrics.mjs";
import { planSource } from "./refactor-plan.mjs";
import { saveCheckpointBytes } from "./candidate-bundle.mjs";
import { campaignPolicyHash, synchronizeCampaignPolicy } from "./campaign-policy.mjs";
import { baseCampaignPolicy, identityPolicy } from "./campaign-check-catalog.mjs";
import { scheduledChecks, validateCheckSchedule, eligibleScheduledNames } from "./check-schedule.mjs";
import { unresolvedConstraints } from "./refactor-constraints.mjs";
import { campaignPreflight, preflightText } from "./mission-preflight.mjs";

export function createBoundMilestone(ctx, prompt, id, autonomous, signal, expected) {
  return bind(ctx, { id, prompt, autonomous, signal, expected });
}

export async function bindMilestone(ctx, id, task, signal, expected) {
  const child = await bind(ctx, { id, task, autonomous: task.autonomous, signal, expected });
  return child.refactor;
}

async function available(ctx, workspace, request, expected) {
  const { directory, root } = workspace;
  const { id, autonomous } = request;
  const current = await read(state(directory));
  assertCampaignSelection(ctx, directory, current, expected, autonomous);
  if (!Object.hasOwn(current.steps, id)) throw new Error("Unknown milestone " + id);
  if (current.root !== root || request.task && request.task.root !== root) throw new Error("Campaign checkout changed");
  const restart = !autonomous && request.expected?.restartCancelledId === id ? id : undefined;
  if (!readyMilestones(current, restart).some(step => step.id === id) || expected?.milestone && expected.milestone !== id)
    throw new Error("Milestone or prerequisite state changed");
  if (await optional(reservation(directory))) throw new Error("A milestone is reserved. Resume or recover it.");
  return current;
}

async function ticket(ctx, workspace, request) {
  const { directory, root } = workspace;
  const current = await available(ctx, workspace, request, request.expected);
  const plan = await planSource(root, current.path);
  if (plan.planHash !== current.planHash || plan.text !== current.text || digest(JSON.stringify(current.steps)) !== current.planHash)
    throw new Error("Approved refactoring plan changed");
  const global = await read(join(directory, "global.json"));
  const origin = await read(join(global.baselineTask, "task.json"));
  const pending = current.reapplied?.[request.id];
  if (pending && (pending.status !== "APPLIED" || pending.checkpoint !== current.checkpoint))
    throw new Error("Candidate application is incomplete or obsolete");
  const source = pending?.source ?? current.checkpoint;
  const tree = await snapshot(root, {signal: request.signal});
  if (request.task && request.task.baselineHash !== source || digest(JSON.stringify(tree)) !== source)
    throw new Error("Working tree changed since the last checkpoint");
  const proof = await campaignPreflight(current, directory, [current.steps[request.id]], tree, request.signal, {global, origin});
  if (proof.missing.length) throw new Error(preflightText(proof));
  return { directory, campaign: current.id, revision: current.revision, planHash: current.planHash, checkpoint: current.checkpoint,
    origin, scope:current.steps[request.id].scope, policyHash: campaignPolicyHash(current), execution: current.execution,
    meter: { ...(request.task ?? origin), ...current.execution }, source, pending };
}

async function bind(ctx, request) {
  const workspace = await campaignWorkspace(ctx.cwd);
  const { directory } = workspace;
  const selected = await withCampaignLock(directory, () => ticket(ctx, workspace, request));
  let structure;
  try {
    structure = selected.pending ? await read(join(selected.pending.directory, "structural-baseline.json")) :
      await captureStructure(selected.meter, request.signal, selected.scope);
  } finally {
    await chargeCapture(selected);
  }
  return withCampaignLock(directory, async () => {
    const current = await available(ctx, workspace, request, selected);
    if (campaignPolicyHash(current) !== selected.policyHash) throw new Error("Campaign policy changed during handoff");
    if (JSON.stringify(current.reapplied?.[request.id]) !== JSON.stringify(selected.pending))
      throw new Error("Reapplied candidate changed before handoff");
    const tree = await snapshot(workspace.root, { signal: request.signal });
    if (digest(JSON.stringify(tree)) !== selected.source) throw new Error("Working tree changed while binding the milestone");
    const task = request.task ?? await openTask(ctx, request.prompt, selected.origin, request.signal);
    try {
      task.autonomous = request.autonomous;
      if (task.baselineHash !== selected.source) throw new Error("Milestone checkout changed during task initialization");
      await bindInputs(task, selected.origin, current, request.id, tree);
      await saveBase(task, current, selected, tree, request.id);
      ensureStructuralBudget(task, request.signal);
      await save(join(task.directory, "structural-baseline.json"), structure);
      if (!tree.files[current.path] && (await planSource(task.root, current.path)).text !== current.text)
        throw new Error("Ignored plan changed during milestone handoff");
      request.signal?.throwIfAborted();
      await reserve(ctx, directory, current, task, request.id);
      return task;
    } catch (error) {
      if (!request.task) await rm(task.directory, { recursive: true, force: true });
      throw error;
    }
  });
}

// Never overwrite a newer campaign or replenish credits spent by another measurement.
async function chargeCapture(selected) {
  const before = selected.execution?.analysisMs;
  if (before == null || before === selected.meter.analysisMs) return;
  const spent = before - selected.meter.analysisMs;
  await withCampaignLock(selected.directory, async () => {
    const current = await optional(state(selected.directory));
    if (current?.id !== selected.campaign || current.revision !== selected.revision ||
        current.checkpoint !== selected.checkpoint || current.execution?.analysisMs == null ||
        await optional(reservation(selected.directory))) return;
    current.execution.analysisMs = Math.max(0, current.execution.analysisMs - spent);
    await save(state(selected.directory), current);
  });
}

async function bindInputs(task, origin, current, id, tree) {
  if (origin.policyFile !== task.policyFile) throw new Error("Campaign policy file differs from the original selection");
  const approved = current.artifactPolicy?.initial ?? baseCampaignPolicy(origin);
  const base = baseCampaignPolicy(task);
  if (origin.policyHash !== task.policyHash ||
      JSON.stringify(identityPolicy(base)) !== JSON.stringify(identityPolicy(approved)))
    throw new Error("Campaign engineering policy changed");
  Object.assign(task, current.execution);
  if (current.checkCatalog) {
    for (const path of origin.tools.protected??[])
      if (JSON.stringify(origin.tools.inputs[path])!==JSON.stringify(task.tools.inputs[path]))
        throw new Error("Original protected verification input changed: "+path);
  }
  await synchronizeCampaignPolicy(task, current, id, tree);
  validateCheckSchedule(task.policy, current.steps);
  const missing = unresolvedConstraints(current.steps[id], task);
  if (missing.length) throw new Error("Milestone constraints NOT VERIFIED: " + missing.join(", "));
  task.goal = current.goal ?? task.goal;
}

async function saveBase(task, current, { directory, pending }, tree, id) {
  const scope = current.steps[id].scope;
  if (!pending) return saveCheckpointBytes(task.directory, task.root, tree, scope);
  const original = await checkpoint(directory, current);
  if (changes(original, tree).some(path => !scope.some(entry => contains(entry, path))))
    throw new Error("Reapplied candidate outside milestone scope");
  await cp(join(pending.directory, "checkpoint-bytes"), join(task.directory, "checkpoint-bytes"), { recursive: true, errorOnExist: true, force: false });
  await save(join(task.directory, "baseline.json"), original);
  task.baselineHash = current.checkpoint;
  task.base = original.base;
  if (pending.origin === "autonomous") task.recoveredCandidate = true;
}

async function reserve(ctx, directory, current, task, id) {
  const session = ctx.sessionManager?.getSessionId();
  const row = { directory, campaign: current.id, id, step: current.steps[id], planHash: current.planHash,
    revision: current.revision, session };
  if (scheduledChecks(task.policy).length) row.eligibleChecks = eligibleScheduledNames(task.policy, current.steps, id, current.results);
  await save(join(task.directory, "task.json"), { ...task, refactor: row });
  await save(reservation(directory), { id, task: task.id, session, checkpoint: current.checkpoint, status: "PAUSED" });
  task.refactor = row;
}
