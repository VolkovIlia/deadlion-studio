import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { digest, persist, read, save, snapshot } from "./evidence.mjs";
import { exhausted, timeLeft } from "./execution.mjs";
import { ownerAlive } from "./refactor-state.mjs";

// A job belongs to this OMP process/session. Never detach an unowned evaluator.
// After a restart a pending manifest is interrupted, not a completed sample.
const jobs = new Map();
const key = task => task?.directory;
const pathFor = (task, id) => {
  if (!/^[a-f0-9-]{36}$/.test(id ?? "") || !task.operations?.includes(id))
    throw new Error("Unknown operation for this task");
  return join(task.directory, "operations", id + ".json");
};
export const activeOperation = task => jobs.get(key(task))?.record;
const identity = task => digest(JSON.stringify({
  task: task.id, baseline: task.baselineHash, policy: task.policy,
  contract: task.approvalHash, candidate: task.candidate,
}));

export async function startOperation(task, run, missionSignal, kind = "verification") {
  if (typeof run !== "function") throw new Error("Use the registered verifier operation");
  if (jobs.has(key(task))) throw new Error("Collect or cancel the existing operation first");
  if (missionSignal?.aborted || exhausted(task)) throw new Error("Mission cancelled or budget exhausted");
  const controller = new AbortController();
  const id = randomUUID();
  const job = { controller, record: { id, task: task.id, kind, status: "PENDING" } };
  jobs.set(key(task), job);
  try {
    Object.assign(job.record, { identity: identity(task),
      source: digest(JSON.stringify(await snapshot(task.cwd, { signal: missionSignal }))),
      started: Date.now() });
    task.operations = [...task.operations ?? [], id];
    await save(pathFor(task, id), job.record);
    task.lastOperation = job.record;
    await persist(task);
  } catch (error) {
    jobs.delete(key(task));
    throw error;
  }
  const signal = missionSignal ? AbortSignal.any([controller.signal, missionSignal]) : controller.signal;
  job.signal = signal;
  const remaining = timeLeft(task);
  const timer = Number.isFinite(remaining) && remaining <= 2147483647 ?
    setTimeout(() => controller.abort(), Math.max(1, remaining)) : undefined;
  job.done = (async () => {
    try {
      if (signal.aborted) throw new Error("Cancelled");
      const report = await run(signal);
      job.record = { ...job.record, status: signal.aborted ? "CANCELLED" :
        report?.receipt && report.status !== "CANCELLED" ? "COMPLETE" : "INTERRUPTED",
        report, finished: Date.now() };
    } catch (error) {
      job.record = { ...job.record, status: signal.aborted ? "CANCELLED" : "INTERRUPTED",
        reason: error.message, finished: Date.now() };
    } finally {
      clearTimeout(timer);
      task.lastOperation = job.record;
      await save(pathFor(task, id), job.record);
      await persist(task);
    }
  })();
  // Observe errors even if OMP stops before the next collect call.
  job.done.catch(() => {});
  return job.record;
}

export async function operationStatus(task, id) {
  const path = pathFor(task, id);
  const job = jobs.get(key(task));
  if (job?.record.id === id) return { ...job.record, alive: job.record.status === "PENDING" };
  const saved = await read(path);
  return { ...saved, alive: false,
    status: saved.status === "PENDING" ? "INTERRUPTED" : saved.status };
}

export async function collectOperation(task, id, validate, signal, waitMs = 10000) {
  const job = jobs.get(key(task));
  if (!job || job.record.id !== id) {
    const saved = await operationStatus(task, id);
    throw new Error("Operation not owned by this live session: " + saved.status + "; run a fresh check on the same task");
  }
  if (job.record.status === "PENDING") {
    let timer, abort;
    try {
      await Promise.race([job.done, new Promise(resolve => {
        timer = setTimeout(resolve, waitMs);
        abort = resolve;
        if (signal?.aborted) resolve();
        else signal?.addEventListener("abort", abort, { once: true });
      })]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }
  const record = job.record;
  const pending = () => ({ status: "NOT VERIFIED", operation: { id, state: "PENDING" } });
  if (record.status === "PENDING" || signal?.aborted) return pending();
  if (job.collecting) return pending();
  job.collecting = true;
  let retain = false;
  const ensureOwned = () => {
    if (jobs.get(key(task)) !== job || job.signal?.aborted || job.controller.signal.aborted)
      throw new Error("Operation cancelled during collection");
  };
  try {
    await job.done;
    if (record.status !== "COMPLETE") throw new Error(record.reason ?? record.status);
    ensureOwned();
    if (record.identity !== identity(task) || record.source !== digest(JSON.stringify(await snapshot(task.cwd, { signal }))))
      throw new Error("Operation inputs or checkout changed");
    const valid = typeof validate === "function" && await validate(record.report, signal);
    ensureOwned();
    if (signal?.aborted) { retain = true; return pending(); }
    if (!valid) throw new Error("Completed operation evidence is stale or unverified");
    task.lastOperation = { ...record, collected: Date.now() };
    await persist(task);
    ensureOwned();
    if (signal?.aborted) { retain = true; return pending(); }
    return record.report;
  } catch (error) {
    // Polling/collection is itself an OMP tool call. Its local abort must not
    // consume an otherwise completed operation or invalidate its evidence.
    if (signal?.aborted && jobs.get(key(task)) === job &&
        !job.signal?.aborted && !job.controller.signal.aborted && record.status === "COMPLETE") {
      retain = true;
      return pending();
    }
    throw error;
  } finally {
    job.collecting = false;
    if (!retain && jobs.get(key(task)) === job) jobs.delete(key(task));
  }
}

export async function cancelOperation(task, id) {
  pathFor(task, id);
  const job = jobs.get(key(task));
  if (!job || job.record.id !== id) throw new Error("No live operation with this identity");
  job.controller.abort();
  await job.done.catch(() => {});
  jobs.delete(key(task));
  const record = { ...job.record, status: "CANCELLED" };
  await save(pathFor(task, id), record);
  task.lastOperation = record;
  delete task.fullGate;
  delete task.contractEvidence;
  if (record.kind === "baseline") delete task.baselineReceipt;
  await persist(task);
  return record;
}

export async function stopOperations(task) {
  const job = task && jobs.get(key(task));
  if (job) await cancelOperation(task, job.record.id);
  for (const id of task?.operations ?? []) {
    if (!/^[a-f0-9-]{36}$/.test(id)) continue;
    const legacy = await read(join(task.directory, "operations", id, "manifest.json")).catch(() => undefined);
    if (!legacy || legacy.task !== task.id || legacy.id !== id || legacy.status === "CANCELLED") continue;
    if (!await ownerAlive({pid:legacy.pid,start:legacy.start,boot:legacy.boot})) continue;
    try { process.kill(-legacy.pid,"SIGKILL"); }
    catch (error) { if (error.code !== "ESRCH") throw error; }
    await save(join(task.directory,"operations",id,"manifest.json"),{...legacy,status:"CANCELLED"});
  }
}
