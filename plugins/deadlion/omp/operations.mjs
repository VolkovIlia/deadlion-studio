// Session-owned full verification jobs. No detached evaluator survives the
// controller's cancellation signal. Persist only real gate receipts, never a
// fabricated result inferred from a missing PID or partial stdout.
import { randomUUID } from "node:crypto";
import { digest, persist, snapshot } from "./evidence.mjs";
import { exhausted } from "./execution.mjs";
import { ownerAlive } from "./refactor-state.mjs";
import { join } from "node:path";
import { read } from "./evidence.mjs";

const jobs = new Map();
const identity = task => digest(JSON.stringify({
  id: task.id, baseline: task.baselineHash, policy: task.policy,
  contract: task.approvalHash, tools: task.tools,
}));
const source = async (task, signal) => digest(JSON.stringify(await snapshot(task.cwd, { signal })));
export function currentOperation(task) {
  return jobs.get(task?.id)?.record;
}

export async function startOperation(task, run, signal) {
  if (typeof run !== "function") throw new Error("Use the session-owned full verifier");
  if (jobs.has(task.id)) throw new Error("Collect or cancel the existing operation first");
  if (signal?.aborted || exhausted(task)) throw new Error(exhausted(task) || "CANCELLED");
  const controller = new AbortController();
  const id = randomUUID();
  const record = { id, task: task.id, status: "PENDING", started: Date.now() };
  const job = { record, controller };
  jobs.set(task.id, job);
  const cancel = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  task.lastOperation = { ...record };
  try { await persist(task); }
  catch (error) {
    signal?.removeEventListener("abort", cancel);
    jobs.delete(task.id);
    throw error;
  }
  job.promise = (async () => {
    try {
      job.source = await source(task, controller.signal);
      if (controller.signal.aborted) throw new Error("CANCELLED");
      job.report = await run(controller.signal);
      if (controller.signal.aborted) throw new Error("CANCELLED");
      job.identity = identity(task);
      job.record.status = "COMPLETE";
    } catch (error) {
      job.record.status = controller.signal.aborted ? "CANCELLED" : "INTERRUPTED";
      job.record.reason = error.message;
    } finally {
      signal?.removeEventListener("abort", cancel);
      task.lastOperation = { ...record };
      await persist(task).catch(error => {
        record.status = "INTERRUPTED";
        record.reason = error.message;
      });
    }
  })();
  return { ...record };
}

function get(task, id) {
  const job = jobs.get(task.id);
  if (!job || job.record.id !== id)
    throw new Error("Unknown or interrupted operation; start a fresh check in this same task");
  return job;
}

export async function operationStatus(task, id) {
  const job = get(task, id);
  if (job.record.status === "PENDING" && job.promise) {
    let timer;
    try {
      await Promise.race([job.promise, new Promise(resolve => { timer = setTimeout(resolve, 5000); })]);
    } finally { clearTimeout(timer); }
  }
  return { ...job.record, alive: job.record.status === "PENDING" };
}

export async function collectOperation(task, id, validate) {
  const job = get(task, id);
  if (job.record.status === "PENDING") throw new Error("The operation has not finished");
  await job.promise;
  jobs.delete(task.id);
  if (job.record.status !== "COMPLETE")
    throw new Error(job.record.reason || "Operation interrupted or cancelled");
  if (job.identity !== identity(task) || job.source !== await source(task))
    throw new Error("Checkout or verification inputs changed; rerun the same task's gate");
  if (!job.report?.receipt) throw new Error(job.report?.reason || "The operation did not produce a gate receipt");
  if (validate) await validate(task, job.report);
  task.lastOperation = { ...job.record, receipt: job.report.receipt, collected: Date.now() };
  await persist(task);
  return job.report;
}

export async function cancelOperation(task, id) {
  const job = get(task, id);
  job.controller.abort();
  await job.promise;
  jobs.delete(task.id);
  job.record.status = "CANCELLED";
  task.lastOperation = { ...job.record };
  await persist(task);
  return { ...job.record };
}

export async function stopOperations(task) {
  if (!task) return;
  const job = jobs.get(task.id);
  if (job) await cancelOperation(task, job.record.id);
  // Clean up exact recorded legacy worker identities, not arbitrary PIDs.
  for (const id of task.operations ?? []) {
    if (!/^[a-f0-9-]{36}$/.test(id)) continue;
    const record = await read(join(task.directory, "operations", id, "manifest.json")).catch(() => undefined);
    if (!record || record.task !== task.id || record.status === "CANCELLED") continue;
    if (!await ownerAlive({ pid: record.pid, start: record.start, boot: record.boot })) continue;
    try { process.kill(-record.pid, "SIGKILL"); }
    catch (error) { if (error.code !== "ESRCH") throw error; }
  }
}
