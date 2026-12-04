import { preparationSignal } from './startup.mjs';
import { persist, restoreTask } from './evidence.mjs';
import { selectCampaign } from './campaign-context.mjs';
import { foreignOperation, stopOperations } from './operations.mjs';
import { movedCheckout, needsNewTask, resolveTaskInput, resumeInput } from './task-input.mjs';
import { operatorWait, pauseForOperator } from './approval-wait.mjs';
import { probeLegacyInputs } from './gate.mjs';

export const taskEntry = 'deadlion.engineering.task';
export const terminal = new Set(['VERIFIED', 'BLOCKED', 'WAITING', 'AWAITING_APPROVAL', 'AWAITING_RESTART', 'CANCELLED', 'INCOMPLETE']);

export async function loadTask(controller, ctx, request) {
  const { prior, selection, expected, newRequest, existingOnly, prompt } = request;
  const [transition, milestone] = selection?.split(' ') ?? [];
  if (transition === 'recover') return controller.resumeReserved(ctx, milestone);
  const view = controller.campaigns.get(controller.session(ctx));
  const verify = request.verify && (!view || view.decision.kind === 'diverged');
  if (view && !newRequest && !existingOnly && !verify) return;
  let task = await prior ?? view?.reference ?? await restoreTask(ctx, taskEntry, { allowMoved: newRequest && ctx.mode === 'tui' });
  ctx[preparationSignal]?.throwIfAborted();
  if (foreignOperation(task, ctx.sessionManager?.getSessionId()))
    throw Object.assign(new Error("Open the owning session for this verification operation"), {checkoutConflict:true});
  if (transition === 'milestone' && expected) {
    const child = await controller.createTask(ctx, prompt, milestone, false, controller.signal(ctx), expected);
    controller.release(ctx, task);
    return child;
  }
  if ((newRequest || existingOnly || !prior || verify && task?.refactor) &&
      (task?.refactor || task?.refactorFinal || task?.baselineCapture || task?.campaign || expected)) {
    const advance = (newRequest && !milestone) || !!expected;
    const replay = await selectCampaign(controller, ctx, expected ?? task, advance, controller.signal(ctx), advance || verify);
    const manual = transition === 'milestone' && ['waiting', 'ready'].includes(replay?.view?.decision.kind);
    if (replay?.next || expected || (replay?.view && !manual)) return replay?.task;
    if (replay) task = replay.task;
  }
  if (existingOnly || operatorWait(task) || task?.preflightBlocker && selection !== 'new') return task;
  if (newRequest && task?.last?.receipt && task.last.failures?.some(f =>
    f.name === 'verification' && f.status === 'NOT VERIFIED' && f.requalification === undefined && !f.restartRequired)) {
    const report = await probeLegacyInputs(task, task.last, controller.signal(ctx));
    if (report && await pauseForOperator(task, report, ctx)) return task;
  }
  return ordinaryRequest(controller, ctx, task, request, milestone);
}

async function ordinaryRequest(controller, ctx, task, { newRequest, prompt, selection }, milestone) {
  const input = resolveTaskInput(task, ctx, selection, newRequest);
  const nativeGoal = controller.nativeGoals.get(controller.session(ctx));
  const signal = ctx[preparationSignal];
  const moved = newRequest && task ? await movedCheckout(task,{signal}) : { external: [] };
  signal?.throwIfAborted();
  if (moved.external.length && selection !== 'new' && task.state !== 'VERIFIED' && !milestone) {
    throw Object.assign(new Error('Checkout moved during unfinished mission. Review the changes, then explicitly /deadlion resume or /deadlion new; original baseline retained.'),
      { checkoutConflict: true, taskId: task.id, revision: moved.revision, paths: moved.external });
  }
  if (!needsNewTask(task, { milestone, selection, newRequest, nativeGoal }) && !moved.external.length)
    return resumeInput(task, input, { newRequest, terminal, nativeGoal });
  if (task?.refactor && !terminal.has(task.state)) throw new Error('Stop or finish the active refactoring milestone before starting another task');
  if (task) { await stopOperations(task); controller.release(ctx, task); }
  const child = await controller.createTask(ctx, prompt, milestone, selection?.startsWith('campaign '));
  if (moved.external.length) {
    child.supersedes = { task: task.id, baselineHash: task.baselineHash, base: task.base,
      revision: moved.revision, reason: 'checkout moved', paths: moved.external.slice(0, 40), at: Date.now() };
    await persist(child);
    ctx.ui?.notify?.(`Deadlion: checkout moved since task ${task.id}; started ${child.id} with a fresh baseline. The previous baseline and receipts are retained.`, 'info');
  }
  return child;
}
