import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { collectOperation, operationStatus, parkOperation, restoreCompletedOperation, startOperation } from "../plugins/deadlion/omp/operations.mjs";
import { cancelOperation } from "../plugins/deadlion/omp/operations.mjs";
import { registerVerifier } from "../plugins/deadlion/omp/task-verification.mjs";

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), "dl-operation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", root]);
  await writeFile(join(root, "candidate"), "baseline\n");
  execFileSync("git", ["-C", root, "add", "-A"]);
  execFileSync("git", ["-C", root, "-c", "user.name=F", "-c", "user.email=f@example.invalid",
    "commit", "-qm", "base"]);
  const directory = await mkdtemp(join(tmpdir(), "dl-operation-state-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { root, directory, task: { id: "task", root, cwd: root, directory, receipts: [] } };
}

async function settle(task, id) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const status = await operationStatus(task, id);
    if (!status.alive) return status;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error("operation did not finish");
}

test("a full gate job is collected only in its owning live session", async t => {
  const { task } = await workspace(t);
  const started = await startOperation(task, async () => ({ status: "PASS", receipt: "gate.json" }));
  await settle(task, started.id);
  const collected = await collectOperation(task, started.id, async () => true);
  assert.equal(collected.status, "PASS");
  assert.equal(task.baselineReceipt, undefined);
  await assert.rejects(collectOperation(task, started.id, async () => true), /not owned/);
});

test("cancel aborts the live verifier and cannot become a completed sample", async t => {
  const { task } = await workspace(t);
  const started = await startOperation(task, signal => new Promise(resolve =>
    signal.addEventListener("abort", () => resolve({status:"CANCELLED"}), {once:true})));
  assert.equal((await operationStatus(task, started.id)).alive, true);
  const cancelled = await cancelOperation(task, started.id);
  assert.equal(cancelled.status, "CANCELLED");
  await assert.rejects(collectOperation(task, started.id, async () => true), /not owned/);
});

test("a changed checkout invalidates the completed operation", async t => {
  const { root, task } = await workspace(t);
  const started = await startOperation(task, async () => ({ status: "PASS", receipt: "gate.json" }));
  await settle(task, started.id);
  await writeFile(join(root, "candidate"), "changed\n");
  await assert.rejects(collectOperation(task, started.id, async () => true), /checkout changed/);
});

test("an interrupted or foreign operation cannot supply evidence", async t => {
  const { task } = await workspace(t);
  const started = await startOperation(task, async () => { throw new Error("interrupted"); });
  await settle(task, started.id);
  await assert.rejects(collectOperation(task, started.id, async () => true), /interrupted/);
  await assert.rejects(operationStatus(task, "../../task"), /Unknown operation/);
});

function harness(controller) {
  const tool = {};
  const pi = { registerTool: spec => Object.assign(tool, spec),
    zod: { object: () => ({}), enum: () => ({ optional: () => ({}) }), string: () => ({ optional: () => ({}) }) } };
  registerVerifier(pi, controller);
  return tool;
}

test("an interrupted local tool call keeps the mission pending", async t => {
  const { task } = await workspace(t);
  const caller = new AbortController();
  caller.abort();
  let checked = 0;
  const controller = {
    taskFor: async () => task,
    signal: (_ctx, signal) => signal,
    fullCheck: async () => { checked++; throw new Error("aborted by the host"); },
  };
  const tool = harness(controller);
  const outcome = await tool.execute("call", {}, caller.signal, undefined, { agent: { kind: "main" } });
  const payload = JSON.parse(outcome.content[0].text);
  assert.equal(checked, 1);
  assert.equal(payload.status, "NOT VERIFIED");
  assert.equal(payload.operation.state, "INTERRUPTED");
  assert.equal(payload.operation.kind, "baseline");
  assert.match(payload.guidance, /long-operation route/);
  assert.equal(JSON.parse(await readFile(join(task.directory, "task.json"), "utf8")).lastOperation.state, "INTERRUPTED");
});

test("a mission abort still surfaces the failure instead of a pending result", async t => {
  const { task } = await workspace(t);
  const caller = new AbortController();
  caller.abort();
  const controller = {
    taskFor: async () => task,
    signal: () => caller.signal,
    fullCheck: async () => { throw new Error("mission aborted"); },
  };
  const tool = harness(controller);
  await assert.rejects(tool.execute("call", {}, caller.signal, undefined, { agent: { kind: "main" } }),
    /mission aborted/);
});

test("mission cancellation terminates the owned operation without collecting a verdict", async t => {
  const { task }=await workspace(t);
  const mission=new AbortController();
  const job=await startOperation(task,signal=>new Promise(resolve=>{
    if(signal.aborted) return resolve({status:"CANCELLED"});
    signal.addEventListener("abort",()=>resolve({status:"CANCELLED"}),{once:true});
  }),mission.signal);
  mission.abort();
  const status=await settle(task,job.id);
  assert.equal(status.status,"CANCELLED");
  await assert.rejects(collectOperation(task,job.id,async()=>true),/CANCELLED|Cancelled/);
});

test("local collection abort does not discard a completed operation", async t => {
  const { task } = await workspace(t);
  const started = await startOperation(task, async () => ({ status: "PASS", receipt: "gate.json" }));
  await settle(task, started.id);
  const caller = new AbortController();
  const first = await collectOperation(task, started.id, async () => {
    caller.abort();
    return false;
  }, caller.signal);
  assert.equal(first.operation.state, "PENDING");
  assert.equal((await operationStatus(task, started.id)).status, "COMPLETE");
  assert.equal((await collectOperation(task, started.id, async () => true)).status, "PASS");
});

test("cancel during collection cannot return PASS", async t => {
  const { task } = await workspace(t);
  const started = await startOperation(task, async () => ({ status: "PASS", receipt: "gate.json" }));
  await settle(task, started.id);
  await assert.rejects(collectOperation(task, started.id, async () => {
    await cancelOperation(task, started.id);
    return true;
  }), /cancelled during collection/);
  assert.equal((await operationStatus(task, started.id)).status, "CANCELLED");
});

test("foreign collection request preserves the current baseline and live result", async t => {
  const { task } = await workspace(t);
  const { collectVerificationOperation } = await import("../plugins/deadlion/omp/task-verification.mjs");
  const started = await startOperation(task, async () => ({ status: "PASS", receipt: "gate.json" }),
    undefined, "baseline");
  await settle(task, started.id);
  task.baselineReceipt = "baseline.json";
  task.fullGate = { status: "PASS" };
  const controller = { verified: new Map([[task.id, task.fullGate]]) };
  await assert.rejects(collectVerificationOperation(controller, task, "not-an-operation"), /Unknown operation/);
  assert.equal(task.baselineReceipt, "baseline.json");
  assert.equal(task.fullGate.status, "PASS");
  assert.equal(controller.verified.get(task.id).status, "PASS");
  await cancelOperation(task, started.id);
});

test("completed but uncollected operation cannot pass after the mission aborts", async t => {
  const { task } = await workspace(t);
  const mission = new AbortController();
  const started = await startOperation(task, async () => ({ status: "PASS", receipt: "gate.json" }), mission.signal);
  await settle(task, started.id);
  mission.abort();
  await assert.rejects(collectOperation(task, started.id, async () => true), /cancelled during collection/);
});


test("sealed completed operation survives a clean session shutdown and reload", async t => {
  const { task }=await workspace(t);
  const started=await startOperation(task,async()=>({status:"PASS",receipt:"gate.json"}));
  await settle(task,started.id);
  await parkOperation(task);
  const saved=JSON.parse(await readFile(join(task.directory,"task.json"),"utf8"));
  assert.equal(saved.lastOperation.owner,null);
  assert.equal((await restoreCompletedOperation(saved)).id,started.id);
  assert.equal((await collectOperation(saved,started.id,async()=>true)).status,"PASS");
  const collected=JSON.parse(await readFile(join(task.directory,"task.json"),"utf8"));
  assert.ok(collected.lastOperation.collected);
  assert.equal(await restoreCompletedOperation(collected),undefined);
});

test("restored operation cannot reuse evidence when checkout changed", async t=>{
  const {task,root}=await workspace(t);
  const started=await startOperation(task,async()=>({status:"PASS",receipt:"gate.json"}));
  await settle(task,started.id);
  await parkOperation(task);
  task.fullGate={status:"PASS"};
  await writeFile(join(root,"candidate"),"different");
  assert.equal(await restoreCompletedOperation(task),undefined);
  assert.equal(task.lastOperation.status,"INTERRUPTED");
  assert.equal(task.fullGate,undefined);
});

test("pending operations are cancelled rather than parked",async t=>{
  const {task}=await workspace(t);
  const started=await startOperation(task,signal=>new Promise(resolve=>{
    if(signal.aborted)return resolve({status:"CANCELLED"});
    signal.addEventListener("abort",()=>resolve({status:"CANCELLED"}),{once:true});
  }));
  await parkOperation(task);
  assert.equal((await operationStatus(task,started.id)).status,"CANCELLED");
  assert.equal(await restoreCompletedOperation(task),undefined);
});
