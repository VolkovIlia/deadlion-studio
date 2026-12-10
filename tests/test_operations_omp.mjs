import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { collectOperation, operationStatus, parkOperation, restoreCompletedOperation, startOperation } from "../plugins/deadlion/omp/operations.mjs";
import { cancelOperation } from "../plugins/deadlion/omp/operations.mjs";
import { registerVerifier, verifierOperation } from "../plugins/deadlion/omp/task-verification.mjs";
import { EngineeringSession } from "../plugins/deadlion/omp/performance.mjs";
import { openTask } from "../plugins/deadlion/omp/evidence.mjs";
import { verify } from "../plugins/deadlion/omp/gate.mjs";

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

test("a collected verification from another session does not block a fresh operation", async t => {
  const { task } = await workspace(t);
  const old = await startOperation(task, async () => ({status:"PASS", receipt:"gate.json"}),
    undefined, "verification", "previous-session");
  await settle(task,old.id);
  const ctx = { sessionManager: { getSessionId: () => "current-session" } };
  const controller = {fullCheck: async () => ({status:"NOT VERIFIED", receipt:"new-gate.json"})};
  await assert.rejects(verifierOperation(controller,task,ctx,{op:"start"}),/owning session/);
  await collectOperation(task,old.id,async()=>true);
  const {operation} = await verifierOperation(controller,task,ctx,{op:"start"});
  assert.equal(operation.session,"current-session");
  assert.notEqual(operation.id,old.id);
  await settle(task,operation.id);
  await cancelOperation(task,operation.id);
  assert.ok((await operationStatus(task,old.id)).collected);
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
  // Parked operation record and on-disk task pointer still agree.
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


test("process crash after sealing preserves actual gate receipt; restart revalidates it",async t=>{
  const {root,directory}=await workspace(t);
  const stateRoot=await mkdtemp(join(tmpdir(),"dl-restart-state-"));
  t.after(()=>rm(stateRoot,{recursive:true,force:true}));
  const policy=join(directory,"policy.json"), ready=join(directory,"ready");
  await writeFile(policy,JSON.stringify({checks:[{name:"candidate",type:"artifact",scope:["candidate"],
    requirement:"expected candidate bytes",argv:["python3","-c","from pathlib import Path; assert Path('candidate').read_text()=='verified\\n'"]}]}));
  const evidenceURL=new URL("../plugins/deadlion/omp/evidence.mjs",import.meta.url).href;
  const gateURL=new URL("../plugins/deadlion/omp/gate.mjs",import.meta.url).href;
  const operationURL=new URL("../plugins/deadlion/omp/operations.mjs",import.meta.url).href;
  const code=[
    "import {writeFile,readFile} from 'node:fs/promises';",
    "const {openTask}=await import("+JSON.stringify(evidenceURL)+");",
    "const {verify}=await import("+JSON.stringify(gateURL)+");",
    "const {startOperation}=await import("+JSON.stringify(operationURL)+");",
    "const task=await openTask({cwd:"+JSON.stringify(root)+"},'Implement candidate.');",
    "await writeFile("+JSON.stringify(join(root,"candidate"))+",'verified\\n');",
    "const operation=await startOperation(task,signal=>verify(task,signal,Infinity));",
    "while(true){const saved=JSON.parse(await readFile(task.directory+'/task.json'));",
    "if(saved.lastOperation?.status==='COMPLETE'){await writeFile("+JSON.stringify(ready)+",task.directory);break;}",
    "await new Promise(r=>setTimeout(r,25));}",
    "setInterval(()=>{},1000);"
  ].join("\n");
  const env={...process.env,XDG_STATE_HOME:stateRoot,DL_ENGINEERING_POLICY:policy};
  const child=spawn(process.execPath,["--input-type=module","-e",code],{env,stdio:"ignore"});
  const closed=once(child,"close");
  t.after(async()=>{child.kill("SIGKILL");await closed;});
  let taskDir;
  for(let n=0;n<200;n++){
    taskDir=await readFile(ready,"utf8").catch(()=>undefined);
    if(taskDir)break;
    await new Promise(r=>setTimeout(r,25));
  }
  assert.ok(taskDir,"actual verifier did not seal a result");
  child.kill("SIGKILL");
  await closed;
  const task=JSON.parse(await readFile(join(taskDir,"task.json"),"utf8"));
  const baseline=task.baselineHash;
  const {collectVerificationOperation}=await import("../plugins/deadlion/omp/task-verification.mjs");
  const restored=await restoreCompletedOperation(task);
  assert.equal(restored.id,task.lastOperation.id);
  const report=await collectVerificationOperation({verified:new Map()},task,restored.id);
  assert.equal(report.status,"PASS");
  assert.equal(task.baselineHash,baseline);
  assert.equal(JSON.parse(await readFile(report.receipt,"utf8")).task,task.id);
  assert.ok(task.lastOperation.collected);
});


test("approved many-sample declarations bypass the short stop hook",async()=>{
  const {longContractDeclaration}=await import("../plugins/deadlion/omp/task-verification.mjs");
  assert.equal(longContractDeclaration({budget:{peak_rss_kib:100000}}),false);
  assert.equal(longContractDeclaration({relative_budget:{peak_rss_kib:2}}),true);
  assert.equal(longContractDeclaration({scaling:{dimensions:{n:[1,2,4]}}}),true);
  assert.equal(longContractDeclaration({budget:{latency_p95_ns:1000}}),true);
});

test("rejected collected result is retired and same session can start again",async t=>{
  const {task}=await workspace(t);
  const started=await startOperation(task,async()=>({status:"PASS",receipt:"gate.json"}));
  await settle(task,started.id);
  await assert.rejects(collectOperation(task,started.id,async()=>false),/stale or unverified/);
  assert.equal((await operationStatus(task,started.id)).status,"INTERRUPTED");
  assert.equal(task.lastOperation.owner,null);
  assert.equal(await restoreCompletedOperation(task),undefined);
  const next=await startOperation(task,async()=>({status:"PASS",receipt:"new.json"}));
  assert.equal((await collectOperation(task,next.id,async()=>true)).receipt,"new.json");
});

for (const route of ["stop", "operator"]) test(`pending job is collected by ${route} without shell access`, async t => {
  const { root } = await workspace(t);
  const ctx = { cwd:root, sessionManager:{getSessionId:() => "owner", getBranch:() => []} };
  const c = new EngineeringSession({});
  const task = await openTask(ctx, "Summarize without changing files");
  c.tasks.set("owner", task);
  let release, runs = 0;
  const barrier = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  const job = await startOperation(task, async signal => {
    runs++;
    await barrier;
    return verify(task, signal);
  }, undefined, "verification", "owner");
  for (const toolName of ["bash", "eval", "write"]) {
    assert.equal((await c.tool_call({toolName,input:{}}, ctx))?.block, true, toolName);
  }
  if (route === "operator") {
    const status = await c.transition("operation status " + job.id, ctx);
    assert.equal(status.operation.id, job.id);
    c.tasks.set("other", task);
    await assert.rejects(c.transition("operation collect " + job.id, {...ctx,
      sessionManager:{getSessionId:() => "other", getBranch:() => []}}), /owning session/);
  }
  release();
  if (route === "stop") assert.equal(await c.session_stop({}, ctx), undefined);
  else assert.equal((await c.transition("operation collect " + job.id, ctx)).status, "PASS");
  assert.equal(task.state, "VERIFIED");
  assert.ok(task.lastOperation.collected);
  const repeated = await c.transition("operation collect " + job.id, ctx);
  assert.equal(repeated.operation.state, "ALREADY_COLLECTED");
  assert.equal(runs, 1);
  assert.deepEqual(task.receipts, [task.last.receipt]);
});
