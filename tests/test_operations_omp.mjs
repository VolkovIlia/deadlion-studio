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

test("a long operation becomes evidence only after the complete protocol", async t => {
  const { directory, task } = await workspace(t);
  task.approved = join(directory, "contract.json");
  await writeFile(task.approved, JSON.stringify({ benchmark: { runs: 16 } }));
  const script = "import json,sys; print(json.dumps({'status':'VERIFIED','parameters':{'runs':16}}))";
  const started = await startOperation(task, ["python3", "-c", script]);
  assert.equal(started.status, "PENDING");
  await settle(task, started.id);
  const collected = await collectOperation(task, started.id);
  assert.equal(collected.status, "VERIFIED");
  assert.equal(task.baselineReceipt, collected.receipt);
  assert.equal(JSON.parse(await readFile(collected.receipt, "utf8")).parameters.runs, 16);

  const short = await startOperation(task, ["python3", "-c",
    "import json; print(json.dumps({'status':'VERIFIED','parameters':{'runs':1}}))"]);
  await settle(task, short.id);
  await assert.rejects(collectOperation(task, short.id), /planned timing protocol/);
});

test("a cancelled operation is never a completed sample", async t => {
  const { task } = await workspace(t);
  const started = await startOperation(task, ["python3", "-c", "import time; time.sleep(30)"]);
  assert.equal((await operationStatus(task, started.id)).alive, true);
  const cancelled = await cancelOperation(task, started.id);
  assert.equal(cancelled.status, "CANCELLED");
  await assert.rejects(collectOperation(task, started.id), /cancelled/);
});

test("a changed checkout invalidates an unfinished operation", async t => {
  const { root, task } = await workspace(t);
  const started = await startOperation(task, ["python3", "-c",
    "import json; print(json.dumps({'status':'VERIFIED','parameters':{'runs':16}}))"]);
  await settle(task, started.id);
  await writeFile(join(root, "candidate"), "changed\n");
  await assert.rejects(collectOperation(task, started.id), /checkout changed/);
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
