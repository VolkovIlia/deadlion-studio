import { join } from 'node:path';
import { read } from './evidence.mjs';
import { outcome } from './task-input.mjs';

// A newly loaded verifier may retry a restart receipt. A challenge, in contrast,
// belongs to the durable task and cannot be cleared by restarting the process.
const restartHere = new WeakSet();

// A controller can retain this object after another instance has resumed it.
// Never qualify or park a newer durable decision using that cached challenge.
export async function currentApproval(task) {
  const saved = await read(join(task.directory, 'task.json'));
  return JSON.stringify(task) === JSON.stringify(saved);
}
export function operatorFailure(report) {
  return report?.failures?.find(f => f.name === 'verification' &&
    (f.restartRequired || /^[0-9a-f]{64}$/.test(f.requalification)));
}

export function operatorWait(task) {
  if (task?.state !== 'AWAITING_APPROVAL' && !(task?.state === 'AWAITING_RESTART' && restartHere.has(task))) return;
  const failure = operatorFailure(task.last);
  if (!failure) return;
  const next = failure.restartRequired ? 'Restart OMP and reopen this same session.' :
    'Use deadlion_verify action=requalify for a native review. Manual alternative: /deadlion requalify '+failure.requalification;
  return { state: task.state, status: 'NOT VERIFIED', receipt: task.last.receipt, next,
    ...(failure.restartRequired ? {restartRequired:true} : {requalification:failure.requalification}) };
}

export function approvalMessage(wait) {
  return `${wait.state} · ${wait.status}. ${wait.next}`;
}

export function waitReason(task) {
  const wait = operatorWait(task);
  return wait ? approvalMessage(wait) : task?.preflightBlocker;
}

export async function pauseForOperator(task, report, ctx) {
  const failure = operatorFailure(report);
  if (!failure) return false;
  if (operatorWait(task) && task.last.receipt === report.receipt) return true;
  task.last = report;
  if (!task.receipts.includes(report.receipt)) task.receipts.push(report.receipt);
  task.state = failure.restartRequired ? 'AWAITING_RESTART' : 'AWAITING_APPROVAL';
  if (failure.restartRequired) restartHere.add(task);
  delete task.recovery?.pending;
  delete task.fullGate;
  task.blocker = approvalMessage(operatorWait(task));
  await outcome(task, ctx ?? {});
  return true;
}
