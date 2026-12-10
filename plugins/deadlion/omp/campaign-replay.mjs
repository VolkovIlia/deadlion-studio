import {inheritReady} from "./auto-prerequisite.mjs";
import {installBootstrapAtCheckpoint} from "./campaign-automation.mjs";
import { join } from "node:path";
import { changes, digest, read, save, snapshot, stateHome } from "./evidence.mjs";
import { reconsiderDeferredLocked } from "./deferred-inputs.mjs";
import { retryAtHandoff, retryOwner } from "./deferred-retry.mjs";
import { planSource } from "./refactor-plan.mjs";
import { recoverAnnotations } from "./plan-annotations.mjs";
import { campaignPreflight, preflightText } from "./mission-preflight.mjs";
import { contains } from "./coverage.mjs";
import { matchesBoundPolicy } from "./campaign-policy.mjs";
import { exhausted } from "./execution.mjs";
import { activeOperation } from "./operations.mjs";
import { currentApproval } from "./approval-wait.mjs";
import { resumeQualifiedPython } from "./requalify.mjs";
import { backfillGrantLineage } from "./campaign-check-catalog.mjs";
import * as candidates from "./refactor-candidates.mjs";
import { campaignAuthorized, campaignWorkspace, checkpoint, loadReservedTask, optional, ownerAlive,
  claimReservation, ownerIdentity, readyMilestones, reservation, state, withCampaignLock } from "./refactor-state.mjs";

const status = "/deadlion refactor status";
const run = "/deadlion refactor run";
const recover = "/deadlion refactor recover";
const stop = (kind, reason, action = status) => ({ kind, reason, action });
const corrupt = reason => stop("corrupt", "Campaign integrity error: " + reason);

function reference(input) {
  if (input?.refactor) return input.refactor;
  if (input?.refactorFinal) return { campaign: input.missionId, directory: input.refactorFinal };
  if (input?.campaign) return input;
}

function selection(current, directory) {
  return { campaign: current.id, directory, revision: current.revision, planHash: current.planHash,
    checkpoint: current.checkpoint, goal: current.goal };
}

function alreadyReleased(current, task) {
  const id = task?.refactor?.id;
  if (!id) return true;
  if (current.results[id]?.task === task.id || current.retired?.[task.id] === id) return true;
  const blocker = current.blockers?.[id];
  // Before blocker records existed, DEFERRED was the only durable release marker.
  return current.milestones?.[id] === "DEFERRED" && (!blocker || blocker.task === task.id);
}

function legacyOwner(ctx, current, task, active) {
  const session = ctx.sessionManager?.getSessionId();
  if (current.selection || !session || task?.autonomous !== true || task.refactor?.campaign !== current.id ||
      task.cwd !== ctx.cwd || task.root !== current.root || task.directory !== join(stateHome(), task.id)) return false;
  return task.refactor.session === session || active?.task === task.id && active.id === task.refactor.id && active.session === session;
}

async function planProblem(current, recover) {
  if (digest(JSON.stringify(current.steps)) !== current.planHash)
    throw new Error("Registered milestone graph does not match its fingerprint");
  let spec;
  try { spec = await planSource(current.root, current.path); }
  catch (error) {
    const reason = error.code === "ENOENT" ? "file missing" : error.message;
    return `Registered plan ${current.path} is unavailable or invalid: ${reason}`;
  }
  if (spec.planHash === current.planHash && spec.text === current.text) return;
  if (recover && await recover(spec)) return;
  return `Working plan ${current.path} differs from registered revision ${current.revision}: ${planDelta(current.steps, spec.steps)}`;
}

function planDelta(before, after) {
  const added = Object.keys(after).filter(id => !Object.hasOwn(before, id));
  const removed = Object.keys(before).filter(id => !Object.hasOwn(after, id));
  const changed = Object.keys(before).filter(id => Object.hasOwn(after, id) && JSON.stringify(before[id]) !== JSON.stringify(after[id]));
  return [["added", added], ["removed", removed], ["changed", changed]]
    .filter(([, ids]) => ids.length).map(([kind, ids]) => `${kind}: ${ids.join(", ")}`).join("; ") || "plan text changed";
}

async function checkoutState(current, directory, signal, planIssue) {
  const tree = await snapshot(current.root, { signal });
  const source = digest(JSON.stringify(tree));
  const applied = Object.values(current.reapplied ?? {}).find(row => row.status === "APPLIED" &&
    row.checkpoint === current.checkpoint && row.source === source);
  const prior = await checkpoint(directory, current);
  if (!planIssue && (source === current.checkpoint || applied)) return { tree };
  const paths = changes(prior, tree);
  const reason = [planIssue, `Checkout differs from verified checkpoint ${current.checkpoint}: ${paths.length} changed paths`]
    .filter(Boolean).join(". ");
  const planOnly = planIssue && paths.every(path => path === current.path);
  return { ...stop("diverged", reason, planOnly ?
    "Run deadlion_verify action=replan with the plan path and a rationale to register this declaration change." :
    "Run deadlion_verify action=reconcile when the diff touches no tested bytes; otherwise restore the verified bytes, then retry."), paths };
}

function obsoleteReservation(current, active) {
  return current.results[active.id]?.task === active.task ||
    current.milestones?.[active.id] === "DEFERRED" && current.blockers?.[active.id]?.task === active.task;
}

async function reserved(ctx, current, directory, input, active, repair, signal) {
  const session = ctx.sessionManager?.getSessionId();
  if (session && active.session !== session && active.owner && !await ownerAlive(active.owner)) {
    // OMP gives every restart a new session id. Adopt the orphaned reservation
    // here, before authorization and handoff decisions are made.
    active.session = session;
    active.owner = await ownerIdentity();
    current.selection = { ...current.selection, session };
    await save(reservation(directory), active);
    await save(state(directory), current);
  }
  const problem=await reservationProblem(current,active,input,session);
  if(problem)return problem;
  return reservedPlan(ctx,current,directory,input,active,repair,signal);
}

async function reservationProblem(current,active,input,session) {
  const live = await ownerAlive(active.owner);
  // Only a recorded process that died is orphaned. A parked reservation
  // (owner null) still belongs to its session until it is recovered.
  const orphaned = Boolean(active.owner) && !live;
  if (!session || (active.session !== session && !orphaned) || live && active.owner.pid !== process.pid)
    return { ...stop("foreign", `Milestone ${active.id} is reserved by another OMP session or process.`,
      "Resume the owning OMP session after its current process stops."), milestone: active.id };
  if (current.pendingRestore)
    return { ...stop("restore", `Interrupted restoration of ${active.id}; its checkout is not available for handoff.`, recover), milestone: active.id };
  if (obsoleteReservation(current, active))
    return { ...stop("obsolete", `Reservation for ${active.id} outlived the recorded attempt.`, recover), milestone: active.id };
  if (current.results[active.id]) return corrupt("reserved milestone has a result from another attempt");
  if (current.status !== "ACTIVE") return stop("waiting", "Campaign is " + current.status, "/deadlion refactor resume");
  if (input?.refactor && input.id !== active.task && !alreadyReleased(current, input))
    return corrupt("reservation does not match the selected attempt");
}

async function reservedPlan(ctx,current,directory,input,active,repair,signal) {
  const task = input?.id === active.task && input.refactor ? input :
    await loadReservedTask(ctx, join(stateHome(), active.task), active.task);
  const valid = validateReserved(ctx, current, directory, active, task);
  if (valid.kind !== "active") return valid;
  const canRepair = repair && annotationOwner(ctx,current,active,task);
  const issue = await planProblem(current, canRepair && (spec => recoverAnnotations(current, task, active, spec, signal)));
  if (issue) return stop("diverged", issue,
    "Restore the registered plan, or edit it and run deadlion_verify action=replan with a rationale (Retires: retires a dead prerequisite).");
  if (task.state === "AWAITING_APPROVAL") {
    if (task === input && !await currentApproval(task))
      return stop("obsolete", "This cached approval wait is no longer the recorded milestone attempt.");
    if (repair && (!input?.refactor || input.id === active.task))
      valid.resumedPython = await resumeApproval(ctx,current,active,task,signal);
  }
  return valid;
}

function annotationOwner(ctx,current,active,task) {
  const owned = campaignAuthorized(ctx, current) || legacyOwner(ctx, current, task, active) || !task.autonomous;
  return owned && (!task.refactor.session || task.refactor.session === active.session);
}

function approvalOwner(ctx,current,task) {
  const session = ctx.sessionManager?.getSessionId();
  return session && ctx.agent?.kind !== "sub" && task.autonomous && task.refactor.session === session &&
    current.selection?.session === session && ["campaign","run"].includes(current.selection.kind);
}

async function resumeApproval(ctx,current,active,task,signal) {
  if (!approvalOwner(ctx,current,task) || current.retired?.[task.id] ||
      active.annotationRecovery !== task.refactor.annotationRecovery ||
      exhausted(task) || exhausted(current.execution ?? {}) || activeOperation(task) ||
      !task.lastOperation?.collected && ["COMPLETE","PENDING"].includes(task.lastOperation?.status)) return false;
  if (!await matchesBoundPolicy(task,current,signal)) return false;
  if (!await resumeQualifiedPython(task,signal)) return false;
  await claimReservation(task,current,active,await ownerIdentity(),await ownerAlive(active.owner));
  return true;
}

function validateReserved(ctx, current, directory, active, task) {
  const row = task.refactor;
  if (task.cwd !== ctx.cwd || task.root !== current.root || task.directory !== join(stateHome(), active.task) ||
      row.campaign !== current.id || row.directory !== directory || row.id !== active.id ||
      row.revision !== undefined && row.revision !== current.revision || row.planHash !== current.planHash ||
      active.checkpoint !== current.checkpoint || task.baselineHash !== current.checkpoint ||
      JSON.stringify(row.step) !== JSON.stringify(current.steps[row.id]))
    return corrupt("reserved milestone, plan revision or checkpoint changed");
  return { kind: "active", milestone: row.id, task };
}

async function waiting(current, preferred, directory, owner) {
  const unfinished = Object.values(current.steps).filter(step => !current.results[step.id]);
  const blocked = unfinished.find(step => step.id === preferred && current.milestones?.[preferred] === "DEFERRED") ??
    unfinished.find(step => current.milestones?.[step.id] === "DEFERRED") ?? unfinished[0];
  const id = blocked.id;
  const dependencies = unfinished.filter(step => step.depends.some(dep => !current.results[dep]))
    .map(step => step.id + " waits for " + step.depends.filter(dep => !current.results[dep]).join(", "));
  const stage = current.milestones?.[id] ?? "waiting";
  const claim = stage === "DEFERRED" ? await deferredClaim(current.blockers?.[id], id, directory) : { reason: stage };
  const action = stage !== "DEFERRED" ?
    (stage === "CANCELLED" && readyMilestones(current, id).some(step => step.id === id) ? "/deadlion refactor begin " + id : status) :
    deferredAction(claim, id, owner);
  return { ...stop("waiting", `${id}: ${claim.reason}; no independent milestone is ready.`, action), milestone: id, dependencies };
}

function deferredAction({ record }, id, owner) {
  if (!owner) return "/deadlion refactor retry " + id;
  if (record?.commands?.length || Object.keys(record?.tools ?? {}).length)
    return "Run deadlion_verify action=approve_setup for the missing host tool, then action=retry " + id + ".";
  if (/requalification is blocked|Protected verification input changed/i.test(record?.reason ?? ""))
    return "Replan this milestone: retire it (`Retires: " + id + "`) with a replacement stage whose Verify observes the change; the campaign hands it off automatically.";
  if (/verification inputs? changed/i.test(record?.reason ?? ""))
    return "Run deadlion_verify action=retry " + id + " to surface the changed runtime input, then approve it through the native action=requalify question.";
  return "Leave this milestone NOT VERIFIED until its blocker or checkpoint changes.";
}

async function deferredClaim(blocker, id, directory) {
  if (!blocker?.record) return { reason: "deferred without recorded blocker inputs" };
  if (!/^deferrals\/[a-f0-9-]{36}\.json$/.test(blocker.record)) throw new Error("Invalid deferral record");
  const record = await read(join(directory, blocker.record));
  if (record.milestone !== id || record.task !== blocker.task) throw new Error("Deferral record identity changed");
  return { reason: "DEFERRED: " + record.reason, record };
}

async function released(ctx, current, directory, input, authorized, signal, reconsider) {
  if (current.pendingRestore) return corrupt("pending restoration has no milestone reservation");
  if (!alreadyReleased(current, input))
    return corrupt(`missing reservation for active milestone ${input.refactor.id}`);
  const planIssue = await planProblem(current);
  const budget = exhausted(current.execution ?? {});
  const advance = reconsider && authorized && current.status === "ACTIVE" && !budget;
  if (!planIssue && advance && retryOwner(ctx,current)) {
    const resumed = await candidates.resumeAutonomousCandidate(current,directory,signal);
    if (resumed) return resumed;
  }
  const checkout = await checkoutState(current, directory, signal, planIssue);
  if (!checkout.tree) return checkout;
  if (current.status === "COMPLETED") return stop("completed", "Campaign has recorded its final comparison.", "/deadlion refactor report");
  if (current.status !== "ACTIVE") return stop("waiting", "Campaign is " + current.status,
    current.status === "PAUSED" ? "/deadlion refactor resume" : status);
  if (authorized && budget) return stop("waiting", budget, "Leave unfinished milestones NOT VERIFIED.");
  const {ready,proof} = await readyForHandoff(ctx,current,directory,checkout.tree,advance,signal);
  const first = proof.eligible[0];
  if (!first && advance && !input?.refactorFinal) {
    const retried = await resumeDeferred(ctx,current,directory,checkout.tree,signal);
    if (retried) return retried;
  }
  if (!first && proof.missing.length)
    return { ...stop("waiting", proof.missing.join("\n"), proof.action), milestone: ready[0].id,
      ...(authorized && proof.bindable && {bindable:proof.bindable}) };
  const finished = Object.keys(current.steps).every(id => Object.hasOwn(current.results, id));
  if (!first && !finished) return waiting(current, input?.refactor?.id, directory, authorized && ctx.agent?.kind === "main");
  if (!authorized) return { ...stop("waiting", "This session has no authorization to run the campaign.", run), milestone: first?.id };
  if (input?.refactorFinal) return validateFinal(ctx, current, input, finished);
  return first ? { kind: "ready", milestone: first.id } : { kind: "final" };
}

async function resumeDeferred(ctx,current,directory,tree,signal,wanted) {
  const next = await retryAtHandoff(ctx,current,directory,tree,signal,wanted);
  return next?.candidate ? candidates.applyAutonomousCandidate(current,directory,next.candidate,signal) : next;
}

async function readyForHandoff(ctx,current,directory,tree,advance,signal) {
  if (advance) await installBootstrapAtCheckpoint(ctx,current,directory,tree,signal);
  const derive = advance && canDerive(ctx,current);
  // A proved repair makes its parent ready in plan order; it is not a speculative retry.
  if (advance) await reconsiderDeferredLocked(current,directory,current.root,signal,tree,
    {acceptedPrerequisites:derive, authenticatedInputs:retryOwner(ctx,current)});
  const ready = readyMilestones(current);
  if (derive) await inheritReady(current,directory,ready,tree,signal);
  return {ready, proof:await campaignPreflight(current,directory,ready,tree,signal)};
}

function canDerive(ctx,current) {
  return ctx.agent?.kind === "main" && current.selection?.session === ctx.sessionManager?.getSessionId() &&
    ["run","campaign"].includes(current.selection?.kind) && !!current.checkCatalog && !exhausted(current.execution??{});
}

async function validateFinal(ctx, current, task, finished) {
  const origin = await read(join(task.refactorFinal, "global.json"));
  if (task.directory !== origin.baselineTask || task.directory !== join(stateHome(), task.id) ||
      origin.source !== current.baseline || task.finalSession && task.finalSession !== ctx.sessionManager?.getSessionId())
    return corrupt("saved final comparison belongs to a different task or session");
  if (!finished || task.finalCheckpoint !== current.checkpoint || task.finalPlanHash !== current.planHash ||
      task.finalRevision !== undefined && task.finalRevision !== current.revision || task.root !== current.root ||
      task.cwd !== ctx.cwd || task.baselineHash !== current.baseline) return corrupt("saved final task no longer matches the campaign");
  return { kind: "active", task };
}

export async function classifyCampaign(ctx, input, signal, { reconsider = true, repairAnnotations = reconsider } = {}) {
  const ref = reference(input);
  if (!ref && !(input?.baselineCapture && input.git && input.cwd === ctx.cwd)) return;
  try {
    const workspace = await campaignWorkspace(ctx.cwd);
    return await classifyInWorkspace(workspace, ctx, input, ref, signal, { reconsider, repairAnnotations });
  } catch (error) {
    if (signal?.aborted) throw error;
    const reason = error.code === "ENOENT" ? "missing campaign evidence" : error.message;
    return { ...corrupt(reason), campaign: ref?.campaign, directory: ref?.directory, milestone: ref?.id };
  }
}

async function classifyInWorkspace({ directory, root }, ctx, input, ref, signal, options) {
  if (ref && ref.directory !== directory) return { ...stop("obsolete", "Campaign belongs to a different checkout."), campaign: ref.campaign, directory: ref.directory };
  return withCampaignLock(directory, async () => {
    const current = await optional(state(directory));
    if (current && backfillGrantLineage(current)) await save(state(directory), current);
    if (!ref) ref = await baselineReference(current, directory, root, input);
    if (!ref) return;
    if (!sameCampaign(current, ref, root))
      return { ...stop("obsolete", "Selected campaign is absent or was replaced."), campaign: ref.campaign, directory };
    const explicit = ref === input && ref.revision !== undefined;
    if (explicit && staleSelection(current, ref))
      return { ...stop("obsolete", "Explicit campaign selection is stale; review the current revision.", run), campaign: current.id, directory };
    return classifyLocked(ctx, current, directory, input, ref, signal, options, explicit);
  });
}

async function baselineReference(current, directory, root, task) {
  if (!current || task.root !== root || current.root !== root || task.directory !== join(stateHome(), task.id)) return;
  const global = await read(join(directory, "global.json"));
  if (global.baselineTask !== task.directory) return;
  if (global.source !== current.baseline || task.baselineHash !== current.baseline) throw new Error("Original campaign baseline changed");
  return { campaign: current.id, directory };
}

async function classifyLocked(ctx, current, directory, input, ref, signal, { reconsider, repairAnnotations }, explicit) {
    const advance = reconsider && !explicit;
    const active = await optional(reservation(directory));
    const implied = legacyOwner(ctx, current, input, active);
    const authorized = campaignAuthorized(ctx, current) || implied;
    const common = { ...selection(current, directory), authorized, milestone: ref.id };
    const result = active ? await reserved(ctx, current, directory, input, active, repairAnnotations && !explicit, signal) :
      await released(ctx, current, directory, input, authorized, signal, advance);
    if (explicit && changedHandoff(ref, result))
      return { ...common, ...stop("obsolete", "Selected milestone is no longer the ready handoff.", run) };
    if (implied && reconsider && ["ready", "active", "waiting", "final"].includes(result.kind)) {
      current.selection = { kind: "legacy", session: ctx.sessionManager.getSessionId() };
      await save(state(directory), current);
    }
    return { ...common, ...result };
}

function sameCampaign(current, ref, root) {
  return current && ref.campaign && ref.campaign === current.id && current.root === root;
}

function staleSelection(current, ref) {
  return ref.revision !== current.revision || ref.planHash !== current.planHash || ref.checkpoint !== current.checkpoint;
}

function changedHandoff(ref, result) {
  if (!["ready", "final", "active"].includes(result.kind)) return false;
  return ref.kind === "final" ? result.kind !== "final" : Boolean(ref.milestone && result.milestone !== ref.milestone);
}

export async function retryDeferredMilestone(ctx, ref, {milestone}, signal) {
  const {directory,root} = await campaignWorkspace(ctx.cwd);
  if (ref?.directory !== directory || !milestone) throw new Error("Select the owning campaign and deferred milestone");
  return withCampaignLock(directory, async () => {
    const current = await optional(state(directory));
    if (!sameCampaign(current,ref,root) || !retryOwner(ctx,current) || current.pendingRestore ||
        ref.revision !== undefined && staleSelection(current,ref) || await optional(reservation(directory)))
      throw new Error("Deferred retry requires the current owning session and a released checkout");
    if (current.milestones?.[milestone] !== "DEFERRED") throw new Error("Milestone is not deferred: " + milestone);
    const planIssue = await planProblem(current);
    if (!planIssue && current.reapplied?.[milestone]?.status === "PENDING") {
      const resumed = await candidates.resumeAutonomousCandidate(current,directory,signal);
      if (resumed) return {...selection(current,directory), ...resumed, authorized:true};
    }
    const checkout = await checkoutState(current,directory,signal,planIssue);
    if (!checkout.tree) throw new Error(checkout.reason);
    const ready = await campaignPreflight(current,directory,readyMilestones(current),checkout.tree,signal);
    if (ready.eligible.length) throw new Error("Continue the independent ready milestone: " + ready.eligible[0].id);
    const next = await resumeDeferred(ctx,current,directory,checkout.tree,signal,milestone);
    if (!next) throw new Error("No eligible fresh retry at this checkpoint; the milestone remains NOT VERIFIED");
    return {...selection(current,directory), ...next, authorized:true};
  });
}

export async function authorizeCampaignRun(ctx, signal, reference) {
  const { directory, root } = await campaignWorkspace(ctx.cwd);
  const session = ctx.sessionManager?.getSessionId();
  if (!session) throw new Error("Running a campaign requires an identified OMP session");
  return withCampaignLock(directory, async () => {
    const current = await optional(state(directory));
    if (!current || current.root !== root || await optional(reservation(directory)))
      throw new Error("Resolve the current reservation or select an active campaign first");
    if (reference && (reference.directory !== directory || reference.campaign !== current.id))
      throw new Error("The selected campaign belongs to a different checkout or has been replaced");
    const next = await released(ctx, current, directory, undefined, true, signal, true);
    if (!["ready", "final"].includes(next.kind)) throw new Error(next.reason + " Next: " + next.action);
    current.selection = { kind: "run", session };
    await save(state(directory), current);
    return { ...selection(current, directory), ...next, authorized: true };
  });
}

export async function selectManualMilestone(ctx, id, signal) {
  const { directory, root } = await campaignWorkspace(ctx.cwd);
  return withCampaignLock(directory, async () => {
    const current = await optional(state(directory));
    if (!current || current.root !== root || current.pendingRestore || await optional(reservation(directory)))
      throw new Error("Resolve the current reservation or select an active campaign first");
    const step = current.steps[id];
    if (!step || current.results[id]) throw new Error("Milestone is not available: " + id);
    // An owner may re-arm a deferred milestone directly: the fresh attempt is a
    // new gate, the refusal stays in the blocker record as history.
    const deferred = current.milestones?.[id] === "DEFERRED";
    if (!deferred && !readyMilestones(current, id).some(row => row.id === id))
      throw new Error("Milestone is not ready: " + id);
    if (!step.depends.every(dep => current.results[dep]))
      throw new Error("Milestone dependencies are not accepted: " + id);
    const planIssue = await planProblem(current);
    if (planIssue) throw new Error(planIssue);
    const checkout = await checkoutState(current, directory, signal, planIssue);
    // Leftover bytes are admissible only when the milestone owns every path.
    if (!checkout.tree && (!deferred || !checkout.paths?.length ||
        !checkout.paths.every(path => step.scope.some(scope => contains(scope, path)))))
      throw new Error(checkout.reason);
    const tree = checkout.tree ?? await snapshot(root, { signal });
    const proof = await campaignPreflight(current, directory, [step], tree, signal);
    if (proof.missing.length) throw new Error(preflightText(proof));
    const cancelled = current.milestones?.[id] === "CANCELLED";
    if (deferred) {
      current.milestones = { ...current.milestones, [id]: "READY" };
      await save(state(directory), current);
    }
    return { ...selection(current, directory), milestone: id, ...(cancelled && { restartCancelledId: id }) };
  });
}
