import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { approvalHash, digest, persist, read, save, scripts, snapshot } from "./evidence.mjs";
import { ownerAlive, ownerIdentity } from "./refactor-state.mjs";

const home = (task, id) => join(task.directory, "operations", id);
const manifest = (task, id) => join(home(task, id), "manifest.json");

// A long approved measurement outlives one tool call, so its identity, inputs
// and complete timing protocol are pinned before it may become evidence.
export function operationCommand(task) {
  if (!task.approved) throw new Error("An approved contract or baseline is required before starting an operation");
  return [join(scripts, "dl-perf-gate"), task.approved, "--isolated", "--candidate-dir", task.candidate];
}

async function active(task) {
  for (const id of task.operations ?? []) {
    const record = await read(manifest(task, id)).catch(() => undefined);
    if (record && record.status !== "CANCELLED" &&
        await ownerAlive({ pid: record.pid, start: record.start, boot: record.boot }))
      return record;
  }
}

export async function startOperation(task, argv = operationCommand(task), kind = "verification") {
  if (!Array.isArray(argv) || !argv.length || argv.some(item => typeof item !== "string" || !item))
    throw new Error("An operation requires an executable argv");
  if (await active(task)) throw new Error("An operation is already running for this task");
  const id = randomUUID();
  const directory = home(task, id);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const out = openSync(join(directory, "stdout"), "a");
  const err = openSync(join(directory, "stderr"), "a");
  const child = spawn(argv[0], argv.slice(1), { cwd: task.root, detached: true, env: process.env,
    stdio: ["ignore", out, err] });
  child.unref();
  closeSync(out);
  closeSync(err);
  const owner = await ownerIdentity(child.pid);
  const record = { id, task: task.id, kind, argv, source: digest(JSON.stringify(await snapshot(task.cwd))),
    policyHash: task.policyHash ?? null, contractHash: task.approvalHash ?? null,
    started: new Date().toISOString(), pid: child.pid, start: owner.start, boot: owner.boot, status: "PENDING" };
  await save(manifest(task, id), record);
  task.operations = [...task.operations ?? [], id];
  task.lastOperation = record;
  await persist(task);
  return record;
}

export async function operationStatus(task, id) {
  const record = await read(manifest(task, id));
  const alive = await ownerAlive({ pid: record.pid, start: record.start, boot: record.boot });
  return { ...record, alive, status: alive ? "PENDING" : record.status === "CANCELLED" ? "CANCELLED" : "COMPLETE" };
}

export async function collectOperation(task, id) {
  const record = await operationStatus(task, id);
  if (record.status === "PENDING") throw new Error("The operation has not finished");
  if (record.status === "CANCELLED") throw new Error("A cancelled operation is not a completed sample");
  if (record.source !== digest(JSON.stringify(await snapshot(task.cwd))))
    throw new Error("The checkout changed since the operation started");
  if (record.contractHash && task.approved && record.contractHash !== await approvalHash(task))
    throw new Error("The approved contract changed since the operation started");
  const text = (await readFile(join(home(task, id), "stdout"), "utf8")).trim();
  const data = JSON.parse(text.split("\n").at(-1));
  if (!data || typeof data.status !== "string") throw new Error("The operation produced no verdict");
  const planned = (await read(task.approved).catch(() => ({})))?.benchmark?.runs;
  if (Number.isFinite(planned) && data.parameters?.runs !== planned)
    throw new Error("The operation did not complete the planned timing protocol");
  const receipt = join(task.directory, "operation-" + id + ".json");
  await save(receipt, data);
  task.lastOperation = { ...record, status: data.status, receipt, collected: Date.now() };
  task.baselineReceipt ??= receipt;
  await persist(task);
  return { status: data.status, receipt, operation: { id, kind: record.kind, argv: record.argv } };
}

export async function cancelOperation(task, id) {
  const record = await operationStatus(task, id);
  if (record.alive) {
    try { process.kill(-record.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
  }
  const cancelled = { ...record, status: "CANCELLED", cancelled: Date.now() };
  delete cancelled.alive;
  await save(manifest(task, id), cancelled);
  task.lastOperation = { ...cancelled, status: "NOT VERIFIED" };
  await persist(task);
  return cancelled;
}

export async function stopOperations(task) {
  for (const id of task?.operations ?? []) {
    const record = await read(manifest(task, id)).catch(() => undefined);
    if (!record || record.status === "CANCELLED") continue;
    if (!await ownerAlive({ pid: record.pid, start: record.start, boot: record.boot })) continue;
    await cancelOperation(task, id);
  }
}
