import { randomUUID } from "node:crypto";
import { exhausted, limit } from "./execution.mjs";
import { continueAfterFailure } from "./mission.mjs";
import { recoveryContinuation, recoveryDecision, recoveryMessage } from "./recovery.mjs";
import { outcome } from "./task-input.mjs";
import { pauseForOperator } from "./approval-wait.mjs";

async function stop(controller, task, event, ctx, canContinue, reason) {
  task.state = event.signal?.aborted ? "CANCELLED" : "INCOMPLETE";
  delete task.recovery?.pending;
  const next = canContinue && await continueAfterFailure(controller, task, ctx, reason, controller.signal(ctx, event.signal));
  if (controller.campaigns.has(controller.session(ctx))) return;
  if (next) return { decision: "block", reason: next };
  await outcome(task, ctx);
}

export async function correction(controller, task, event, ctx) {
  if (await pauseForOperator(task, task.last, ctx)) return;
  const canContinue = !event.signal?.aborted && !exhausted(task);
  const recovery = recoveryDecision(task, task.last, { dispatch: false });
  if (!canContinue || task.corrections >= limit(task.maxCorrections) ||
      recovery.cycle || recovery.strategy === "DEFER")
    return stop(controller, task, event, ctx, canContinue, recovery.reason);
  const message = recoveryMessage(task, recovery) + " Attempt: " + randomUUID();
  const response = recoveryContinuation(message, controller.session(ctx), controller.blockingContinuations, task.id, recovery.progress);
  if (!response) {
    task.blocker = "Eight recovery attempts made no verified progress. Resume the same mission after reviewing the recorded failures.";
    return stop(controller, task, event, ctx, canContinue, task.blocker);
  }
  task.state = "RECOVERING";
  task.recovery.pending = { record: recovery, message };
  await outcome(task, ctx);
  return response;
}
