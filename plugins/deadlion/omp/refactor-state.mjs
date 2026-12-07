import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, readFile, realpath, rename, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { changes, digest, inventory, read, save, snapshot, stateHome } from "./evidence.mjs";
import { execute } from "./process.mjs";
import { executionSnapshot, migrateExecution } from "./execution.mjs";
import { blockerInputs } from "./blocker-inputs.mjs";
import { assertRestoreProgress, captureEntries, checkRestoreTemps, loadCheckpointBytes, materialize,
  readBundle, replayMaterialization, saveBundle, saveDurable } from "./candidate-bundle.mjs";
import { contains } from "./coverage.mjs";
import { synchronizeCampaignPolicy } from "./campaign-policy.mjs";
import { currentApproval } from "./approval-wait.mjs";

export const state = directory => join(directory, "plan-state.json");
export const reservation = directory => join(directory, "active.json");

export async function campaignWorkspace(cwd) {
  const where = await execute(["git", "rev-parse", "--show-toplevel"], { cwd, timeout: 2000 });
  if (where.code) throw new Error("Refactoring requires a Git worktree");
  const root = await realpath(where.stdout.trimEnd());
  return { root, directory: join(stateHome(), "refactoring", digest(root)) };
}

export async function activeRefactor(cwd) {
  const workspace = await campaignWorkspace(cwd);
  return { ...workspace, current: await optional(state(workspace.directory)) };
}

export function campaignAuthorized(ctx, current) {
  const session = ctx.sessionManager?.getSessionId();
  return Boolean(session && current.selection?.session === session &&
    ["campaign", "run", "legacy"].includes(current.selection.kind));
}

export function assertCampaignSelection(ctx, directory, current, expected, autonomous) {
  if (expected && (expected.campaign !== current.id || expected.directory !== directory ||
      expected.revision !== current.revision || expected.checkpoint !== current.checkpoint ||
      expected.planHash !== current.planHash))
    throw new Error("Campaign selection changed; inspect the current campaign before proceeding");
  if (autonomous && !campaignAuthorized(ctx, current))
    throw new Error("This OMP session is not authorized to run the campaign; use /deadlion refactor run");
}

export async function optional(path) {
  return read(path).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
}

// The mutex lives beside the campaign so archiving cannot replace its inode.
// flock holds it only while the controller owns the pipe, including on SIGKILL.
export async function withCampaignLock(directory, action) {
  await mkdir(dirname(directory), { recursive: true, mode: 0o700 });
  const child = spawn("flock", ["-w", "4", directory + ".lock", "/bin/sh", "-c",
    'printf "locked\\n"; exec cat >/dev/null'], { stdio: ["pipe", "pipe", "ignore"] });
  const closed = new Promise(resolve => child.once("close", resolve));
  child.stdin.on("error", () => {});
  try {
    await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", () => reject(new Error("Refactoring state is busy or flock is unavailable")));
      child.stdout.once("data", resolve);
    });
    return await action();
  } finally {
    child.stdin.end();
    await closed;
  }
}

async function processStart(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  const line = await readFile("/proc/" + pid + "/stat", "utf8").catch(error => {
    if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error;
  });
  const fields = line?.slice(line.lastIndexOf(")") + 2).split(" ");
  if (fields && !["Z", "X", "x"].includes(fields[0])) return fields[19];
}

export async function ownerIdentity(pid = process.pid) {
  return { pid, start: await processStart(pid), boot: (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim() };
}

export async function ownerAlive(owner) {
  if (!owner) return false;
  const current = await ownerIdentity(owner.pid);
  return Boolean(current.start && current.start === owner.start && current.boot === owner.boot);
}

export function matchesReservation(current, active, task) {
  const row = task.refactor;
  return Boolean(active) && active.id === row.id && active.task === task.id && active.checkpoint === task.baselineHash &&
    current.id === row.campaign && current.root === task.root && current.checkpoint === task.baselineHash &&
    current.status === "ACTIVE" && current.planHash === row.planHash &&
    (row.revision === undefined || row.revision === current.revision);
}

export async function activateMilestone(ctx, task, signal) {
  const { directory } = task.refactor;
  await withCampaignLock(directory, async () => {
    const current = await read(state(directory));
    const active = await optional(reservation(directory));
    if (!matchesReservation(current, active, task))
      throw new Error("Milestone reservation is no longer current");
    const session = ctx.sessionManager?.getSessionId();
    const live = await ownerAlive(active.owner);
    const orphaned = Boolean(active.owner) && !live;
    if (active.session !== session && !orphaned)
      throw new Error("Resume the OMP session that owns this milestone");
    if (session && active.session !== session) {
      active.session = session;
      if (current.selection) current.selection = { ...current.selection, session };
      await save(state(directory), current);
    }
    const owner = await ownerIdentity();
    signal?.throwIfAborted();
    if (live && active.owner.pid !== owner.pid)
      throw new Error("Milestone is already running in another OMP process");
    if (current.pendingRestore) {
      await resumeDeferral(task, current, active);
      throw Object.assign(new Error("Interrupted restoration finished; milestone is deferred. Run /deadlion refactor run to continue independent work."),
        { checkoutConflict: true, taskId: task.id });
    }
    if (finishedDeferral(current, active)) {
      await unlink(reservation(directory));
      throw Object.assign(new Error("Recovered completed deferral; run /deadlion refactor run."),
        { checkoutConflict: true, taskId: task.id });
    }
    await synchronizeCampaignPolicy(task,current);
    await claimReservation(task,current,active,owner,live,signal);
  });
}

// Caller holds the campaign lock and has checked the session and prior owner.
export async function claimReservation(task,current,active,owner,live,signal) {
  const {directory} = task.refactor;
  if (!live && active.owner && active.status === "ACTIVE") {
    const prior = await checkpoint(directory, current);
    const tree = await snapshot(task.root,{signal});
    await recordRecovery(directory, active, changes(prior, tree), "automatic-resume", current.checkpoint, tree);
  }
  signal?.throwIfAborted();
  await save(reservation(directory), { ...active, owner, status: "ACTIVE" });
}

export async function parkMilestone(task) {
  if (!task?.refactor) return;
  const { directory } = task.refactor;
  await withCampaignLock(directory, async () => {
    const active = await optional(reservation(directory));
    if (active?.task !== task.id || active.owner?.pid !== process.pid) return;
    if (task.state === "AWAITING_APPROVAL" && !await currentApproval(task)) return;
    const status = ["BLOCKED", "INCOMPLETE"].includes(task.state) && task.last?.failures?.length ? "FAILED" : "PAUSED";
    const current = await read(state(directory));
    current.execution = executionSnapshot(task);
    await save(state(directory), current);
    await save(reservation(directory), { ...active, owner: null, status });
  });
}

export async function loadReservedTask(ctx, directory, id) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid recovery task identity");
  const task = await read(join(directory, "task.json"));
  if (task.id !== id || task.cwd !== ctx.cwd || task.directory !== directory || !task.refactor)
    throw new Error("Recovered task does not match this OMP checkout");
  return task;
}

export async function checkpoint(directory, current) {
  const tree = current.checkpointPath ? await read(join(directory, current.checkpointPath)) :
    (await read(join(directory, "global.json"))).baseline;
  if (digest(JSON.stringify(tree)) !== current.checkpoint) throw new Error("Checkpoint fingerprint changed");
  return tree;
}

export async function recoverReservation({ directory, root }, operation, ctx, select) {
  return withCampaignLock(directory, async () => {
    const current = await read(state(directory));
    const active = await optional(reservation(directory));
    if (!active) return "No milestone reservation.";
    const before = await checkpoint(directory, current);
    const tree = await snapshot(root);
    const changed = changes(before, tree);
    if (await ownerAlive(active.owner))
      throw new Error("The milestone owner is running. Stop the verification before changing its reservation.");
    if (current.pendingRestore) return recoverDeferral(ctx, directory, current, active, operation);
    if (finishedDeferral(current, active)) {
      await unlink(reservation(directory));
      return "Recovered completed deferral. The verified checkpoint is retained.";
    }
    if (current.results[active.id]?.task === active.task && current.checkpoint === current.results[active.id].source) {
      if (changed.length) await recordRecovery(directory, active, changed, operation, current.checkpoint, tree);
      await unlink(reservation(directory));
      return "Verified checkpoint retained. Released its obsolete reservation.";
    }
    const conflict = active.checkpoint && active.checkpoint !== current.checkpoint;
    if (operation === "cancel") return cancelReservation(directory, current, active, changed, tree);
    if (conflict) throw new Error("Reservation belongs to a different checkpoint. Cancel it and review the changes.");
    const session = ctx.sessionManager?.getSessionId();
    if (active.session !== session) {
      if (!active.owner || await ownerAlive(active.owner))
        throw new Error("Open the owning OMP session to recover it, or cancel its reservation");
      if (session) {
        active.session = session;
        if (current.selection) current.selection = { ...current.selection, session };
        await save(state(directory), current);
      }
    }
    const task = await loadReservedTask(ctx, join(stateHome(), active.task), active.task);
    if (!matchesReservation(current, active, task)) throw new Error("Saved task is inconsistent. Review the checkout.");
    await recordRecovery(directory, active, changed, operation, current.checkpoint, tree);
    await save(reservation(directory), { ...active, owner: null, status: "PAUSED" });
    select("recover " + active.task);
    return "Milestone recovered as PAUSED. Resume to reverify the working tree.";
  });
}

async function recoverDeferral(ctx, directory, current, active, operation) {
  if (operation === "cancel") throw new Error("A restoration is pending; recover it before cancelling.");
  const session = ctx.sessionManager?.getSessionId();
  if (active.session !== session) {
    if (!active.owner || await ownerAlive(active.owner))
      throw new Error("Open the owning OMP session to recover the restoration");
    if (session) {
      active.session = session;
      if (current.selection) current.selection = { ...current.selection, session };
      await save(state(directory), current);
    }
  }
  const task = await loadReservedTask(ctx, join(stateHome(), active.task), active.task);
  if (task.refactor.directory !== directory || !matchesReservation(current, active, task))
    throw new Error("Restoration reservation no longer matches the saved attempt");
  await resumeDeferral(task, current, active);
  return "Interrupted restoration finished. The milestone is deferred; run /deadlion refactor run.";
}

async function cancelReservation(directory, current, active, paths, tree) {
  current.milestones ??= {};
  current.milestones[active.id] = "CANCELLED";
  (current.retired ??= {})[active.task] = active.id;
  const saved = /^[a-f0-9-]{36}$/.test(active.task ?? "") &&
    await optional(join(dirname(dirname(directory)), active.task, "task.json")).catch(() => undefined);
  if (saved?.id === active.task && saved.refactor?.campaign === current.id)
    current.execution = executionSnapshot(migrateExecution(saved));
  await recordRecovery(directory, active, paths, "cancel", current.checkpoint, tree);
  await save(state(directory), current);
  await unlink(reservation(directory));
  return paths.length ? "Milestone cancelled. Checkout has unverified changes. Restore the checkpoint before restarting." : "Milestone cancelled.";
}

export async function finalReceiptStatus(current, planHash, source, final, evidence, revalidate) {
  if (current.status !== "COMPLETED" || current.finalPlanHash !== planHash ||
      final?.status !== "PASS" || current.checkpoint !== source || final.source !== source ||
      final.receiptHash !== digest(JSON.stringify(evidence))) return { status: "NOT VERIFIED" };
  try {
    await revalidate();
    return { status: "VERIFIED" };
  } catch (error) { return { status: "NOT VERIFIED", staleInputs: error.message }; }
}

async function recordRecovery(directory, active, paths, operation, checkpointHash, tree) {
  await save(join(directory, "recovery", randomUUID() + ".json"), {
    operation, milestone: active.id, task: active.task, session: active.session, paths,
    status: "NOT VERIFIED", reservedCheckpoint: active.checkpoint, checkpoint: checkpointHash,
    checkout: digest(JSON.stringify(tree)), at: new Date().toISOString(),
  });
}

export async function archiveCampaign({ directory, current }) {
  if (!["COMPLETED", "CANCELLED", "ARCHIVED"].includes(current.status))
    throw new Error("Complete final verification or cancel the campaign before archiving");
  const archive = join(dirname(directory), "history", basename(directory), current.id);
  await mkdir(dirname(archive), { recursive: true, mode: 0o700 });
  const global = await read(join(directory, "global.json"));
  const final = await optional(join(directory, "final-receipt.json"));
  if (global.receipt) await save(join(directory, "receipts", "baseline.json"), await read(global.receipt));
  if (final?.receipt) await save(join(directory, "receipts", "final.json"), await read(final.receipt));
  for (const [id, result] of Object.entries(current.results))
    await save(join(directory, "receipts", id + ".json"), await read(result.receipt));
  await save(state(directory), { ...current, status: "ARCHIVED", archived: new Date().toISOString() });
  await rename(directory, archive);
  return archive;
}

export function readyMilestones(current, restartCancelledId) {
  if (current.status !== "ACTIVE") return [];
  const pending = Object.keys(current.reapplied ?? {});
  return Object.values(current.steps).filter(step => (!pending.length || pending.includes(step.id)) && !current.results[step.id] &&
    !["DEFERRED", "BLOCKED"].includes(current.milestones?.[step.id]) &&
    (current.milestones?.[step.id] !== "CANCELLED" || step.id === restartCancelledId) &&
    step.depends.every(id => current.results[id]));
}

function finishedDeferral(current, active) {
  return current.milestones?.[active.id] === "DEFERRED" &&
    current.blockers?.[active.id]?.task === active.task && active.checkpoint === current.checkpoint;
}

async function commitDeferral(task, current, record) {
  const { directory, id } = task.refactor;
  if (current.reapplied) delete current.reapplied[id];
  current.milestones ??= {};
  current.milestones[id] = "DEFERRED";
  (current.retired ??= {})[task.id] = id;
  current.execution = record.execution;
  current.blockers ??= {};
  current.blockers[id] = { record: record.record, task: task.id, ...record.blocker };
  await saveDurable(join(directory, record.record), {
    milestone: id, task: task.id, reason: record.reason, receipt: record.receipt,
    checkpoint: current.checkpoint, ...record.blocker,
  });
  delete current.pendingRestore;
  await saveDurable(state(directory), current);
  await unlink(reservation(directory));
  return true;
}

async function resumeDeferral(task, current, active) {
  const { directory, id } = task.refactor;
  const journal = current.pendingRestore;
  if (!validJournal(task, current, active, journal))
    throw new Error("Restoration journal identity or isolated checkout approval changed");
  const base = await loadCheckpointBytes(task.directory, current.checkpoint);
  const { manifest } = await readBundle(journal.bundle);
  if (manifest.task !== task.id || manifest.milestone !== id || manifest.checkpoint !== current.checkpoint ||
      digest(JSON.stringify(manifest.base)) !== current.checkpoint ||
      digest(JSON.stringify(manifest.candidate)) !== journal.source ||
      JSON.stringify([...manifest.paths].sort()) !== JSON.stringify(changes(base.tree, manifest.candidate).sort()) ||
      !manifest.paths.every(path => task.refactor.step.scope.some(entry => contains(entry, path))))
    throw new Error("Restoration journal candidate identity changed");
  const entries = manifest.paths.map(path =>
    base.entries.find(entry => entry.path === path) ?? {path, kind:"deleted"});
  await replayMaterialization(task.root,manifest.candidate,base.tree,entries,base.blobs,journal.token);
  return commitDeferral(task, current, journal);
}

function validJournal(task, current, active, journal) {
  const { id, campaign } = task.refactor;
  return journal && journal.task === task.id && journal.milestone === id && current.id === campaign &&
    active.task === task.id && journal.checkpoint === current.checkpoint && task.baselineHash === current.checkpoint &&
    current.candidates?.[id]?.includes(journal.bundle) && task.policy.isolatedCheckout === task.root &&
    current.root === task.root && /^[a-f0-9-]{36}$/.test(journal.token) &&
    /^deferrals\/[a-f0-9-]{36}\.json$/.test(journal.record);
}

export async function deferMilestone(task, reason, ctx) {
  const { directory } = task.refactor;
  return withCampaignLock(directory, async () => {
    const current = await read(state(directory));
    const active = await read(reservation(directory));
    if (!matchesReservation(current, active, task) ||
        active.session !== ctx.sessionManager?.getSessionId() || active.owner?.pid !== process.pid)
      throw new Error("Milestone reservation changed");
    if (current.pendingRestore) return resumeDeferral(task, current, active);
    if (finishedDeferral(current, active)) { await unlink(reservation(directory)); return true; }
    const tree = await snapshot(task.root);
    const evidence = task.last?.receipt && await read(task.last.receipt);
    if (evidence && (digest(JSON.stringify(evidence)) !== task.last.receiptHash ||
        evidence.task !== task.id || evidence.source !== task.last.source))
      throw new Error("Deferred milestone receipt changed");
    const observed = await inventory(task.root, task.policy, {});
    const record = {record: join("deferrals", randomUUID() + ".json"), reason,
      receipt: task.last?.receipt, execution: executionSnapshot(task),
      blocker: blockerInputs(task, tree, evidence, observed.tools)};
    if (digest(JSON.stringify(tree)) === current.checkpoint)
      return commitDeferral(task, current, record);
    return preserveCandidate(task, current, active, tree, record);
  });
}

async function preserveCandidate(task, current, active, tree, record) {
  const { directory, id } = task.refactor;
  const base = await loadCheckpointBytes(task.directory, current.checkpoint);
  const dirty = changes(base.tree, tree);
  const scope = task.refactor.step.scope;
  const foreign = dirty.filter(path => !scope.some(entry => contains(entry, path)));
  if (foreign.length)
    throw new Error("Ambiguous ownership: unverified changes outside milestone scope: " +
      foreign.slice(0, 5).join(", "));
  const captured = await captureEntries(task.root, tree, dirty);
  const bundle = join(directory, "candidates", randomUUID());
  await saveBundle(bundle, { schema: 1, milestone: id, task: task.id, checkpoint: current.checkpoint,
    base: base.tree, candidate: tree, paths: dirty, entries: captured.entries }, captured.blobs);
  await readBundle(bundle);
  current.candidates ??= {};
  (current.candidates[id] ??= []).push(bundle);
  await saveDurable(state(directory), current);
  if (task.policy.isolatedCheckout !== task.root)
    throw new Error("Candidate preserved at " + bundle + "; shared checkout left unchanged. Fix or verify this milestone in place. Only automatic rollback requires an operator-owned isolatedCheckout policy.");
  assertRestoreProgress(tree, base.tree, await snapshot(task.root), dirty);
  const token = randomUUID();
  const entries = dirty.map(path => base.entries.find(entry => entry.path === path) ?? {path,kind:"deleted"});
  await checkRestoreTemps(task.root, entries, token);
  current.pendingRestore = {...record, token, task:task.id, milestone:id, bundle,
    checkpoint:current.checkpoint, source:digest(JSON.stringify(tree))};
  await saveDurable(state(directory), current);
  return resumeDeferral(task, current, active);
}

export async function saveMissionBudget(task, change) {
  const directory = task.refactor?.directory ?? task.refactorFinal;
  if (!directory) return;
  await withCampaignLock(directory, async () => {
    const current = await read(state(directory));
    const active = await optional(reservation(directory));
    if (await ownerAlive(active?.owner) || active && active.task !== task.id ||
        current.id !== (task.refactor?.campaign ?? task.missionId))
      throw new Error("Campaign ownership changed");
    const previous = current.execution ?? executionSnapshot(task);
    current.execution = { ...previous, [change.key]: change.after,
      budgetChanges: [...previous.budgetChanges ?? [], change] };
    await save(state(directory), current);
    Object.assign(task, current.execution);
  });
}
