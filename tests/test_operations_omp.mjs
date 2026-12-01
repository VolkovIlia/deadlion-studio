import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { collectOperation, operationStatus, startOperation } from "../plugins/deadlion/omp/operations.mjs";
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

test("a full verification operation returns its actual report, not a baseline receipt", async t => {
  const { task } = await workspace(t);
  const started = await startOperation(task, async signal => {
    assert.equal(signal.aborted, false);
    await new Promise(resolve => setTimeout(resolve, 50));
    return { status: "NOT VERIFIED", receipt: "real-gate", failures: [{ name: "artifact" }] };
  });
  assert.equal(started.status, "PENDING");
  await settle(task, started.id);
  const collected = await collectOperation(task, started.id);
  assert.equal(collected.status, "NOT VERIFIED");
  assert.equal(collected.receipt, "real-gate");
  assert.equal(task.baselineReceipt, undefined);
  assert.equal(task.lastOperation.receipt, "real-gate");
  await assert.rejects(collectOperation(task, started.id), /Unknown or interrupted/);
});

test("cancelled and failed operations cannot be collected as evidence", async t => {
  const { task } = await workspace(t);
  const started = await startOperation(task, signal => new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error("cancelled"));
    signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
  }));
  const cancelled = await cancelOperation(task, started.id);
  assert.equal(cancelled.status, "CANCELLED");
  await assert.rejects(collectOperation(task, started.id), /Unknown or interrupted/);
  const failed = await startOperation(task, async () => { throw new Error("failed check"); });
  await settle(task, failed.id);
  await assert.rejects(collectOperation(task, failed.id), /failed check/);
});

test("changed checkout invalidates collected evidence", async t => {
  const { root, task } = await workspace(t);
  const started = await startOperation(task, async () => ({ status: "PASS", receipt: "gate" }));
  await settle(task, started.id);
  await writeFile(join(root, "candidate"), "changed\n");
  await assert.rejects(collectOperation(task, started.id), /Checkout or verification inputs changed/);
});

test("mission cancellation terminates the owned operation", async t => {
  const { task } = await workspace(t);
  const mission = new AbortController();
  const started = await startOperation(task, signal => new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error("cancelled"));
    signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
  }), mission.signal);
  mission.abort();
  const status = await settle(task, started.id);
  assert.equal(status.status, "CANCELLED");
  await assert.rejects(collectOperation(task, started.id), /CANCELLED|cancelled/);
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
