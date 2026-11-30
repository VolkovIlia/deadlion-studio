import { randomUUID } from "node:crypto";
import { exhausted, limit } from "./execution.mjs";
import { continueAfterFailure } from "./mission.mjs";
import { recoveryContinuation, recoveryDecision, recoveryMessage } from "./recovery.mjs";
import { outcome } from "./task-input.mjs";

async function stop(controller, task, event, ctx, canContinue, reason) {
  task.state = event.signal?.aborted ? "CANCELLED" : "INCOMPLETE";
  delete task.recovery?.pending;
  const next = canContinue && await continueAfterFailure(controller, task, ctx, reason, controller.signal(ctx, event.signal));
  await outcome(task, ctx);
  if (next) return { decision: "block", reason: next };
}

export async function correction(controller, task, event, ctx) {
  const canContinue = !event.signal?.aborted && !exhausted(task);
  if (canContinue && task.last.failures?.some(check => check.restartRequired)) {
    task.state = "AWAITING_RESTART";
    return outcome(task, ctx);
  }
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
