import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { digest, persist, read, save, snapshot, toolIdentity, verificationContext } from "./evidence.mjs";
import { exhausted, timeLeft } from "./execution.mjs";
import { matchesReservation, optional, ownerAlive, ownerIdentity, reservation, state, withCampaignLock } from "./refactor-state.mjs";
import { saveDurable } from "./candidate-bundle.mjs";

// Running evaluators always belong to one process. A completed receipt may
// survive process loss, but a pending run is never treated as a sample.
const jobs = new Map();
const key = task => task?.directory;
const pathFor = (task, id) => {
  if (!/^[a-f0-9-]{36}$/.test(id ?? "") || !task.operations?.includes(id))
    throw new Error("Unknown operation for this task");
  return join(task.directory, "operations", id + ".json");
};
export const activeOperation = task => jobs.get(key(task))?.record;
// Only the controller waits for a competing collector. A retained result
// becomes available when that collector releases its claim; no timer or
// model turn is needed. A cancelled, collected or parked job cannot wake.
export function onOperationSettled(task, id, collect) {
  const job = jobs.get(key(task));
  if (job?.record.id !== id || job.wakeArmed) return;
  job.wakeArmed = true;
  const deliver = async () => {
    while (jobs.get(key(task)) === job && !job.signal.aborted) {
      if (job.collecting) await job.collecting.promise;
      // A collect can race a new claimant while re-reading the manifest.
      else if (!await collect()) return;
    }
  };
  return job.done.then(deliver, deliver);
}
// OMP's native job waits on the worker. Collection remains an explicit tool
// call so that the agent sees the validated receipt and chooses what follows.
export async function waitForOperation(task, id, {signal, isShutdown}) {
  const job = jobs.get(key(task));
  if (job?.record.id !== id) return operationStatus(task, id);
  let cancellation;
  const abort = () => {
    if (!isShutdown() && jobs.get(key(task)) === job)
      cancellation = cancelOperation(task, id);
  };
  signal.addEventListener("abort", abort, {once:true});
  try {
    if (signal.aborted) abort();
    await job.done;
    return cancellation ? await cancellation : job.record;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export function foreignOperation(task, session) {
  const job = activeOperation(task) ?? task?.lastOperation;
  return job?.session && job.session !== session && !job.collected &&
    ["PENDING", "COMPLETE"].includes(job.status);
}
const identity = task => digest(JSON.stringify({
  task: task.id, baseline: task.baselineHash, policy: task.policy,
  contract: task.approvalHash, candidate: task.candidate,
}));

export async function startOperation(task, run, missionSignal, kind = "verification", session, previous) {
  if (typeof run !== "function") throw new Error("Use the registered verifier operation");
  if (jobs.has(key(task))) throw new Error("Collect or cancel the existing operation first");
  if (missionSignal?.aborted || exhausted(task)) throw new Error("Mission cancelled or budget exhausted");
  const controller = new AbortController();
  const id = randomUUID();
  const job = { controller, record: { id, task: task.id, kind, session, status: "PENDING" } };
  jobs.set(key(task), job);
  try {
    Object.assign(job.record, { schema: 2, owner: await ownerIdentity(), identity: identity(task),
      source: digest(JSON.stringify(await snapshot(task.cwd, { signal: missionSignal }))),
      started: Date.now() });
    if (previous) {
      if (job.record.source !== previous.source || job.record.identity !== previous.identity)
        throw new Error("Operation inputs or checkout changed before fresh verification");
      job.record.replaces = previous.id;
    }
    task.operations = [...task.operations ?? [], id];
    await saveDurable(pathFor(task, id), job.record);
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
      await saveDurable(pathFor(task, id), job.record);
      await persist(task);
    }
  })();
  // Observe errors even if OMP stops before the next collect call.
  job.done.catch(() => {});
  return job.record;
}

function stableRefusal(task, record, evidence) {
  return /^[a-f0-9]{64}$/.test(evidence.integration?.verified ?? "") && evidence.stableInputs === true &&
    evidence.status === record.report.status && evidence.source === record.source &&
    evidence.task === task.id && evidence.baselineHash === task.baselineHash &&
    evidence.verificationContext === verificationContext(task) &&
    JSON.stringify(evidence.policy) === JSON.stringify(task.policy) &&
    digest(JSON.stringify(evidence)) === record.report.receiptHash;
}

function ownsRetry(task, current, active, session) {
  return matchesReservation(current, active, task) && active.session === session &&
    active.owner?.pid === process.pid && !current.pendingRestore && !current.results[active.id] &&
    current.selection?.session === session && ["run","campaign"].includes(current.selection.kind) &&
    !exhausted(current.execution ?? {});
}

// A previous integration's negative verdict is not a reusable receipt. Only
// replace it in the owning, still-reserved autonomous milestone. Keep both
// manifests and never re-run a current verifier's own refusal on resume.
async function replaceUpgradedRefusal(task, record, session, signal, retry) {
  const {report} = record;
  if (!retry || !session || record.session !== session || task.autonomous !== true ||
      task.refactor?.session !== session || record.kind !== "verification" ||
      report.status !== "NOT VERIFIED" || report.source !== record.source ||
      dirname(report.receipt) !== task.directory) return;
  const evidence = await read(report.receipt);
  if (!stableRefusal(task, record, evidence)) return;
  const previous = evidence.integration.verified;
  const {directory} = task.refactor;
  return withCampaignLock(directory, async () => {
    const current = await read(state(directory));
    const active = await optional(reservation(directory));
    if (!ownsRetry(task, current, active, session)) return;
    const tools = await retry.inputs(task, {signal});
    if (tools.integration === previous || evidence.toolIdentity !== toolIdentity({...tools, integration:previous}) ||
        evidence.verificationContext !== verificationContext(task)) return;
    return startOperation(task, retry.run, signal, record.kind, session, record);
  });
}

// Restore only a sealed, uncollected result from this exact task. The durable
// operation manifest and task pointer must agree. A live owner is never stolen.
function completedFor(task, record, pointer, signal) {
  return record.status === "COMPLETE" && record.task === task.id &&
    !record.collected && record.report?.receipt && record.report.status !== "CANCELLED" &&
    digest(JSON.stringify(record)) === digest(JSON.stringify(pointer)) &&
    record.identity === identity(task) && !signal?.aborted && !exhausted(task) &&
    !["CANCELLED","VERIFIED"].includes(task.state);
}

export async function restoreCompletedOperation(task, missionSignal, session, retry) {
  const pointer = task?.lastOperation;
  if (pointer?.session && !pointer.collected && pointer.session !== session)
    throw Object.assign(new Error("Open the owning session to recover its verification operation"), {checkoutConflict:true});
  if (!pointer?.id || pointer.collected || pointer.schema !== 2 ||
      !["PENDING","COMPLETE"].includes(pointer.status) || activeOperation(task)) return;
  return withCampaignLock(join(task.directory,"operation-recovery"), async () => {
    if (activeOperation(task)) return;
    const persisted=await read(join(task.directory,"task.json"));
    if (persisted.id!==task.id ||
        digest(JSON.stringify(persisted.lastOperation??null))!==digest(JSON.stringify(pointer)))
      throw new Error("Stored verification operation changed; reload the owning session");
    const record = await read(pathFor(task,pointer.id));
    if (record.owner && await ownerAlive(record.owner))
      throw new Error("Verification operation still belongs to another live process");
    const matches = completedFor(task, record, pointer, missionSignal) &&
      record.source === digest(JSON.stringify(await snapshot(task.cwd, {signal:missionSignal})));
    if (!matches) {
      // No uncollected or interrupted worker can leave a reusable fullGate.
      delete task.fullGate;
      delete task.contractEvidence;
      if (record.kind === "baseline") delete task.baselineReceipt;
      task.lastOperation = {...record,status:"INTERRUPTED",owner:null,
        reason:"Prior operation incomplete, stale or not durably sealed"};
      await saveDurable(pathFor(task,record.id),task.lastOperation);
      task.longGate = true;
      await persist(task);
      return;
    }
    const fresh = await replaceUpgradedRefusal(task, record, session, missionSignal, retry);
    if (fresh) return fresh;
    const controller = new AbortController();
    const signal = missionSignal ? AbortSignal.any([controller.signal,missionSignal]) : controller.signal;
    const claimed = {...record,owner:await ownerIdentity()};
    // Persist the claim before exposing it; another process cannot claim it
    // while this owner is alive. Collection still revalidates the receipt.
    await saveDurable(pathFor(task,record.id),claimed);
    task.lastOperation = claimed;
    await persist(task);
    jobs.set(key(task),{controller,signal,record:claimed,done:Promise.resolve()});
    return claimed;
  });
}

// On a clean session shutdown retain a completed result, not a live evaluator.
export async function parkOperation(task) {
  const job = task && jobs.get(key(task));
  if (!job) return;
  if (job.record.status !== "COMPLETE" || job.signal?.aborted || job.collecting)
    return cancelOperation(task,job.record.id);
  await job.done;
  if (job.signal?.aborted || jobs.get(key(task)) !== job)
    throw new Error("Verification ownership changed while parking");
  const parked = {...job.record,owner:null};
  await saveDurable(pathFor(task,parked.id),parked);
  task.lastOperation = parked;
  await persist(task);
  jobs.delete(key(task));
}

export async function operationStatus(task, id) {
  const path = pathFor(task, id);
  const job = jobs.get(key(task));
  if (job?.record.id === id) return { ...job.record, alive: job.record.status === "PENDING" };
  const saved = await read(path);
  return { ...saved, alive: false,
    status: saved.status === "PENDING" ? "INTERRUPTED" : saved.status };
}

async function waitForWorker(job, signal, waitMs) {
  if (job.record.status !== "PENDING" || signal?.aborted) return;
  let timer, abort;
  try {
    await Promise.race([job.done, new Promise(resolve => {
      timer = setTimeout(resolve, waitMs);
      abort = resolve;
      signal?.addEventListener("abort", abort, {once:true});
    })]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

function ensureOwned(task, job) {
  if (jobs.get(key(task)) !== job || job.signal?.aborted || job.controller.signal.aborted || exhausted(task))
    throw new Error("Operation cancelled during collection");
}

// Retire a rejected owned result before dropping the live job. Otherwise
// an uncollected COMPLETE pointer could wedge the same process on resume.
async function retireRejected(task, job, error) {
  if (jobs.get(key(task)) !== job) return;
  await withCampaignLock(join(task.directory, "operation-recovery"), async () => {
    if (jobs.get(key(task)) !== job) return;
    const record = {...job.record, owner:null, status:job.signal?.aborted ? "CANCELLED" : "INTERRUPTED", reason:error.message};
    delete task.fullGate;
    delete task.contractEvidence;
    if (record.kind === "baseline") delete task.baselineReceipt;
    task.lastOperation = record;
    await saveDurable(pathFor(task, record.id), record);
    await persist(task);
  });
}

// A tool-local abort must not consume an otherwise complete result.
function locallyInterrupted(task, job, signal) {
  return signal?.aborted && jobs.get(key(task)) === job && !job.signal?.aborted &&
    !job.controller.signal.aborted && job.record.status === "COMPLETE";
}

async function validateCompletion(task, job, validate, signal) {
  await job.done;
  const record = job.record;
  if (record.status !== "COMPLETE") throw new Error(record.reason ?? record.status);
  ensureOwned(task, job);
  if (record.identity !== identity(task) || record.source !== digest(JSON.stringify(await snapshot(task.cwd, {signal}))))
    throw new Error("Operation inputs or checkout changed");
  const valid = typeof validate === "function" && await validate(record.report, signal);
  ensureOwned(task, job);
  if (!signal?.aborted && !valid) throw new Error("Completed operation evidence is stale or unverified");
}

export async function collectOperation(task, id, validate, signal, waitMs = 10000) {
  const job = jobs.get(key(task));
  if (!job || job.record.id !== id) {
    const saved = await operationStatus(task, id);
    throw new Error("Operation not owned by this live session: " + saved.status + "; run a fresh check on the same task");
  }
  await waitForWorker(job, signal, waitMs);
  const record = job.record;
  const pending = () => ({ status: "NOT VERIFIED", operation: { id, state: "PENDING" } });
  if (record.status === "PENDING" || signal?.aborted) return pending();
  if (job.collecting) return pending();
  const claim = job.collecting = Promise.withResolvers();
  let retain = false;
  try {
    await validateCompletion(task, job, validate, signal);
    if (signal?.aborted) { retain = true; return pending(); }
    await withCampaignLock(join(task.directory,"operation-recovery"),async()=>{
      ensureOwned(task, job);
      if(signal?.aborted)return;
      const collected={...record,collected:Date.now()};
      await saveDurable(pathFor(task,id),collected);
      task.lastOperation=collected;
      await persist(task);
      ensureOwned(task, job);
    });
    if (signal?.aborted) { retain = true; return pending(); }
    return record.report;
  } catch (error) {
    if (locallyInterrupted(task, job, signal)) {
      retain = true;
      return pending();
    }
    await retireRejected(task, job, error);
    throw error;
  } finally {
    delete job.collecting;
    claim.resolve();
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
  return withCampaignLock(join(task.directory,"operation-recovery"),async()=>{
    const record = { ...job.record, owner:null, status: "CANCELLED" };
    await saveDurable(pathFor(task, id), record);
    task.lastOperation = record;
    delete task.fullGate;
    delete task.contractEvidence;
    if (record.kind === "baseline") delete task.baselineReceipt;
    await persist(task);
    return record;
  });
}

export async function stopOperations(task) {
  const job = task && jobs.get(key(task));
  if (job) await cancelOperation(task, job.record.id);
  else if (task?.lastOperation?.schema === 2 && !task.lastOperation.collected &&
      ["PENDING","COMPLETE"].includes(task.lastOperation.status)) {
    const record = await read(pathFor(task,task.lastOperation.id));
    if (!record.owner || !await ownerAlive(record.owner)) {
      task.lastOperation = {...record,status:"CANCELLED",owner:null};
      delete task.fullGate;
      delete task.contractEvidence;
      if (record.kind === "baseline") delete task.baselineReceipt;
      await saveDurable(pathFor(task,record.id),task.lastOperation);
      await persist(task);
    }
  }
  await stopLegacyOperations(task);
}

async function stopLegacyOperations(task) {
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
