import { join } from "node:path";
import { persist, read } from "./evidence.mjs";
import { activeRefactor, initialCheckpoint, saveCampaignFinal, startRefactor } from "./refactor.mjs";
import { activateMilestone, deferMilestone, reservation, withCampaignLock, optional } from "./refactor-state.mjs";
import { selectCampaign, showCampaign } from "./campaign-context.mjs";
import { approvalMessage, operatorWait } from "./approval-wait.mjs";
import { planSource } from "./refactor-plan.mjs";
import { baselineProblem, missionPreflight, preflightText } from "./mission-preflight.mjs";
import { recordVerdict } from "./task-input.mjs";

import { launchProposal } from "./campaign-bootstrap.mjs";

async function preflightWait(task, missing, action) {
  task.state = "WAITING";
  task.blocker = task.preflightBlocker = preflightText({missing, action});
  await persist(task);
  await recordVerdict(task, task.blocker);
  return task.blocker;
}

export async function advanceMission(controller, task, ctx, reason, signal) {
  const { task: child, next, view } = await selectCampaign(controller, ctx, task, true, signal);
  if (view) {
    await showCampaign(ctx, view);
    return view.text;
  }
  if (child.refactor) await activateMilestone(ctx, child);
  await controller.prepareTask(child, ctx);
  return `${reason}. Same mission ${child.refactor?.campaign ?? child.missionId}. ${next}`;
}

async function hostBaselineChanged(task,spec,baseline,signal) {
  if (!task.policyFile && !task.policy.setupApproval) return false;
  return !await initialCheckpoint(task,task.root,spec.path,true,signal,baseline);
}

async function originalGate(controller, task, ctx, signal) {
  delete task.preflightBlocker;
  delete task.blocker;
  task.baselineCapture = true;
  const report = await controller.fullCheck(task, signal, ctx);
  // A workload measurement is not a campaign gate.
  if (report.purpose && task.baselineReceipt && !operatorWait(task))
    return controller.fullCheck(task, signal, ctx);
  return report;
}

export async function startMission(controller, task, ctx, plan, signal) {
  if (!plan || task.refactor || task.refactorFinal)
    throw new Error("Provide a project-relative Markdown plan path with path (or plan) before implementation.");
  let spec;
  try { spec = await planSource(task.root, plan); }
  catch (error) {
    return preflightWait(task, [`Plan → ${plan} → ${error.message}`],
      "Supply a valid project-relative milestone plan and retry the campaign before editing implementation files.");
  }
  const baseline = await read(join(task.directory,"baseline.json"));
  const proposal = launchProposal(task,spec,baseline);
  if (proposal?.unsupported.length) return preflightWait(task,proposal.unsupported,
    "Use an original component-scoped pytest selector for offline verification. For a discovered host suite, inspect action=setup and use action=approve_setup only if new authority is needed. Do not run arbitrary plan text.");
  const projected = proposal ? {...task,policy:{...task.policy,checks:[...task.policy.checks ?? [],...proposal.catalog]}} : task;
  const {eligible, missing, action} = await missionPreflight(projected, spec.steps, signal, baseline);
  if (!proposal && !eligible.some(step => !step.depends.length)) return preflightWait(task, missing, action);
  if (await hostBaselineChanged(task,spec,baseline,signal)) return preflightWait(task,["Original checkout changed before host verification."],
    "Restore the original baseline inputs; the campaign did not execute host checks or accept implementation changes.");
  const report = await originalGate(controller, task, ctx, signal);
  if (operatorWait(task)) return approvalMessage(operatorWait(task));
  const problem = baselineProblem(report, task.policy, spec.steps);
  if (problem) return preflightWait(task, [problem, ...missing],
    "Review the failing original baseline before editing; do not accept a functional failure as structural debt.");
  const message = await startRefactor(ctx, plan, task, report.receipt, true, signal, spec);
  const { directory, current } = await activeRefactor(ctx.cwd);
  const next = await advanceMission(controller, { directory, campaign: current.id, goal: task.goal }, ctx, message, signal);
  return missing.length && !proposal ? `${next}\nPreflight gaps (NOT VERIFIED):\n${missing.join("\n")}\nNext for blocked milestones: ${action}` : next;
}

export async function continueAfterFailure(controller, task, ctx, reason, signal) {
  if (!task.autonomous || !task.refactor) return;
  let deferred;
  try {
    deferred = await deferMilestone(task, reason, ctx);
  } catch (error) {
    task.blocker = error.message;
    await persist(task);
    return;
  }
  if (!deferred) {
    task.blocker = "Unverified milestone edits remain. Review and restore or verify them before switching milestones.";
    return;
  }
  task.stageDeferred = true;
  await persist(task);
  return advanceMission(controller, task, ctx, `Milestone ${task.refactor.id} deferred: ${reason}`, signal);
}

export async function commitMission(task, report) {
  return withCampaignLock(task.refactorFinal, async () => {
    if (await optional(reservation(task.refactorFinal))) throw new Error("A milestone is active during final verification");
    await saveCampaignFinal(task, report);
  });
}
