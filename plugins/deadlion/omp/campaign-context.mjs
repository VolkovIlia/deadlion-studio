import { classifyCampaign } from './campaign-replay.mjs';
import { finalRefactorTask, milestonePrompt } from './refactor.mjs';
import { persist, save } from './evidence.mjs';
import { showTaskStatus } from './task-input.mjs';

const referenceOf = d => ({ campaign: d.campaign, directory: d.directory });

export function campaignMessage(d) {
  return [`Campaign ${d.campaign} · WAITING · NOT VERIFIED`, d.milestone && `Milestone ${d.milestone}`,
    d.reason ?? (d.kind === 'ready' ? 'Ready for handoff' : d.kind),
    d.dependencies?.length && `Dependencies: ${JSON.stringify(d.dependencies)}`,
    d.paths?.length && `Changed paths (${d.paths.length}): ${d.paths.join(', ')}`,
    `Next: ${d.action ?? 'Continue in the owning session'}`].filter(Boolean).join('\n');
}

export async function showCampaign(ctx, view) {
  showTaskStatus(ctx, view.text);
  if (process.env.DL_VERDICT_FILE) await save(process.env.DL_VERDICT_FILE, {
    state: 'WAITING', status: 'NOT VERIFIED', mission: view.decision.campaign,
    reason: view.text, next: view.decision.action, scope: 'campaign' });
  return { message: { customType: 'deadlion.campaign', display: false, content: view.text } };
}

// History is a locator. Only the locked classifier and checked handoff grant ownership.
export async function selectCampaign(controller, ctx, input, advance, signal, repairAnnotations = advance) {
  const key = controller.session(ctx);
  let d;
  try { d = await classifyCampaign(ctx, input, signal, { reconsider: advance, repairAnnotations }); }
  catch (error) {
    signal?.throwIfAborted();
    d = { kind: 'corrupt', campaign: input.refactor?.campaign ?? input.missionId ?? input.campaign,
      reason: error.message, action: '/deadlion refactor status' };
  }
  signal?.throwIfAborted();
  if (!d) return;
  if (d.kind === 'active') {
    if (d.resumedPython) controller.verified.delete(d.task.id);
    controller.campaigns.delete(key);
    return { task: d.task };
  }
  const view = rememberView(controller, key, input, d, advance);
  if (!advance || !['ready', 'final'].includes(d.kind)) {
    controller.release(ctx, input.refactor || input.refactorFinal ? input : undefined);
    return { view };
  }
  return handoff(controller, ctx, input, d, signal);
}

function rememberView(controller, key, input, d, advance) {
  const ended = ['waiting', 'ready', 'final', 'completed'].includes(d.kind);
  const reference = ended && advance ? referenceOf(d) : input;
  if (ended && advance && controller.campaigns.get(key)?.reference?.campaign !== d.campaign)
    controller.rememberTask(reference);
  controller.tasks.delete(key);
  const view = { reference, decision: d, text: campaignMessage(d) };
  controller.campaigns.set(key, view);
  return view;
}

async function handoff(controller, ctx, input, d, signal) {
  const key = controller.session(ctx);
  let task;
  if (d.kind === 'ready') task = await controller.createTask(ctx, input.goal ?? '', d.milestone, true, signal, d);
  else {
    task = await finalRefactorTask(ctx, d);
    task.autonomous = true;
    await persist(task);
    controller.rememberTask(task);
  }
  controller.release(ctx, input.refactor || input.refactorFinal ? input : undefined);
  controller.campaigns.delete(key);
  controller.tasks.set(key, task);
  return { task, next: d.kind === 'ready' ? milestonePrompt(task.refactor.step, task.recoveredCandidate) :
    'Run deadlion_verify for final verification against the original campaign baseline.' };
}
