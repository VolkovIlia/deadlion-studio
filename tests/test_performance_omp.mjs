import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { registerPerformance } from "../plugins/deadlion/omp/performance.mjs";
const performance = pi => registerPerformance(pi, { toolDriven:false });
import evolution from "../plugins/deadlion/omp/evolution.mjs";
import { verificationKind } from "../plugins/deadlion/omp/gate-receipt.mjs";
import { algorithmicDisposition, bindInvariantEvidence, escalateAlgorithmic, invariantRequirement, invariantRisk }
  from "../plugins/deadlion/omp/gate.mjs";

test("edit feedback contains a real Ruff diagnostic", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "dl-edit-"));
  await writeFile(join(cwd, "example.py"), "for k, v in table.items():\n    print(v)\n");
  let handler;
  performance({ on(name, fn) { if (name === "tool_result") handler = fn; } });
  const result = await handler({ toolName: "edit", input: { path: "example.py" }, content: [] }, { cwd });
  assert.match(result.content[0].text, /PERF102/);
});

test("a second extension instance sees the consumed iteration", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dl-evolve-"));
  const cwd = join(dir, "repo");
  await mkdir(cwd);
  await writeFile(join(dir, "limits.json"), JSON.stringify({ iterations: 1, deadline: Date.now() + 60000 }));
  process.env.DL_EXPERIMENT = dir;
  function load() {
    let handler;
    evolution({ on(name, fn) { assert.equal(name, "tool_call"); handler = fn; } });
    return handler;
  }
  assert.equal((await load()({ toolName: "init_experiment", input: {} }, { cwd })).block, true);
  assert.equal(await load()({ toolName: "run_experiment" }, { cwd }), undefined);
  assert.equal((await load()({ toolName: "run_experiment" }, { cwd })).block, true);
});

test("independent verifier can reject a keep even with a claimed improvement", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dl-keep-"));
  const cwd = join(dir, "repo");
  await mkdir(cwd);
  await writeFile(join(dir, "limits.json"), JSON.stringify({
    deadline: Date.now() + 30000, check: "/usr/bin/false", iterations: 2,
  }));
  process.env.DL_EXPERIMENT = dir;
  let handler;
  evolution({ on(name, fn) { handler = fn; } });
  const verdict = await handler({ toolName: "log_experiment", input: { status: "keep", metric: 1 } }, { cwd });
  assert.equal(verdict.block, true);
  assert.match(verdict.reason, /verifier rejected/);
});

test("a logged pause stops the next candidate edit before the RPC supervisor exits", async t => {
  const dir = await mkdtemp(join(tmpdir(), "dl-pause-"));
  t.after(() => rm(dir, {recursive:true,force:true}));
  const config = {DL_EXPERIMENT:dir, DL_PAUSE_AFTER:"1", DL_HELPER:"/unused-for-discard"};
  const previous = Object.fromEntries(Object.keys(config).map(k => [k, process.env[k]]));
  Object.assign(process.env, config);
  t.after(() => { for (const [k,v] of Object.entries(previous)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  } });
  function launch() {
    const hooks = {};
    evolution({on(name,fn) { hooks[name] = fn; }, registerTool() {}});
    return hooks;
  }
  const hooks = launch(), ctx = {cwd:join(dir,"repo")};
  const log = {toolName:"log_experiment", toolCallId:"log", input:{status:"discard"}};
  const edit = {toolName:"candidate_shell", toolCallId:"edit", input:{command:"printf bad > candidate"}};
  assert.equal(await hooks.tool_call(log,ctx), undefined);
  await hooks.tool_result({...log,isError:true},ctx);
  assert.equal(await hooks.tool_call(edit,ctx), undefined, "a failed log does not satisfy the pause");
  await hooks.tool_result({...edit,isError:false},ctx);
  assert.equal(await hooks.tool_call(log,ctx), undefined);
  await hooks.tool_result({...log,isError:false},ctx);
  assert.equal((await hooks.tool_call(edit,ctx))?.block, true);
  assert.equal(await launch().tool_call(edit,ctx), undefined, "operator resume starts a new invocation");
});


test("a missing mandatory gate refuses completion with an unverified verdict", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "dl-stop-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const previous = process.env.DL_VERDICT_FILE;
  process.env.DL_PERF_CONTRACT = join(cwd, "missing.json");
  process.env.DL_VERDICT_FILE = join(cwd, "verdict.json");
  const handlers = {};
  try {
    performance({ on(name, fn) { handlers[name] = fn; }, appendEntry() {} });
    const ctx = { cwd, abort() {}, sessionManager: { getSessionId: () => "test", getBranch: () => [] } };
    const started = await handlers.before_agent_start({ prompt: "Implement a change." }, ctx);
    assert.match(started.message.content, /approved contract missing/i);
    const result = await handlers.session_stop({}, ctx);
    assert.equal(result.decision, "block");
    assert.match(result.reason, /NOT VERIFIED/);
    const verdict = JSON.parse(await readFile(process.env.DL_VERDICT_FILE, "utf8"));
    assert.equal(verdict.state, "RECOVERING");
    assert.equal(verdict.report.status, "NOT VERIFIED");
  } finally {
    delete process.env.DL_PERF_CONTRACT;
    if (previous === undefined) delete process.env.DL_VERDICT_FILE;
    else process.env.DL_VERDICT_FILE = previous;
  }
});

test("algorithmic finding escalates Standard mode and routes to executable checks", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "dl-algorithmic-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const area = [{ path: "src/app.rs", component: "src" }];
  const task = { root: cwd, mode: "Standard", route: { mode: "Standard" } };
  const checks = [{ name: "dl-analyze", status: "WARNING", data: { diagnostics: [
    { file: join(cwd, "src/app.rs"), rule: "dl-rust-callback-rebuild", category: "algorithmic",
      evidenceLevel: "HEURISTIC", growth: { operation: "rebuild", boundary: "callback" } },
  ] } }];
  const findings = escalateAlgorithmic(task, checks, area);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].growth.operation, "rebuild");
  assert.equal(task.mode, "Performance");
  assert.equal(task.route.algorithmicOnly, true);
  const disposition = algorithmicDisposition(task, "NOT APPLICABLE", []);
  assert.equal(disposition.length, 1);
  assert.match(disposition[0].name, /^algorithmic disposition /);
  assert.equal(disposition[0].status, "WARNING");

  // A contract for one risk must not discharge another risk.
  const two = { root: cwd, mode: "Performance", route: { mode: "Performance", algorithmic: [
    { id: "a.rs:r:rebuild", file: "a.rs", rule: "r", growth: { operation: "rebuild", dimension: "n" } },
    { id: "b.rs:r:clone", file: "b.rs", rule: "r", growth: { operation: "clone", dimension: "n" } },
  ], algorithmicOnly: true } };
  const covered = [{ status: "PASS", coverage: { type: "algorithmic", findings: ["a.rs:r:rebuild"],
    paths: ["a.rs"], dimension: "n", resolution: "VERIFIED" } }];
  const remaining = algorithmicDisposition(two, "NOT APPLICABLE", covered);
  assert.deepEqual(remaining.map(check => check.name), ["algorithmic disposition b.rs:r:clone"]);

  // A check that ran but produced no measurement discharges nothing.
  const unmeasured = [{ status: "PASS", coverage: { type: "algorithmic", findings: ["a.rs:r:rebuild"],
    paths: ["a.rs"], dimension: "n", resolution: "NOT VERIFIED" } }];
  assert.deepEqual(algorithmicDisposition(two, "NOT APPLICABLE", unmeasured).map(check => check.name),
    ["algorithmic disposition a.rs:r:rebuild", "algorithmic disposition b.rs:r:clone"]);
  const failed = [{ status: "FAIL", coverage: { type: "algorithmic", findings: ["a.rs:r:rebuild"],
    paths: ["a.rs"], dimension: "n", resolution: "VERIFIED" } }];
  assert.deepEqual(algorithmicDisposition(two, "NOT APPLICABLE", failed).map(check => check.name),
    ["algorithmic disposition a.rs:r:rebuild", "algorithmic disposition b.rs:r:clone"]);

  const cheap = { root: cwd, mode: "Standard", route: { mode: "Standard" } };
  const ignored = escalateAlgorithmic(cheap, [{ name: "dl-analyze", data: { diagnostics: [
    { file: join(cwd, "src/app.rs"), rule: "dl-rust-loop-clone", category: "performance", evidenceLevel: "HEURISTIC" },
  ] } }], area);
  assert.deepEqual(ignored, []);
  assert.equal(cheap.mode, "Standard");
  assert.deepEqual(algorithmicDisposition(cheap, "NOT APPLICABLE", []), []);
});

test("stateful pipeline requires invariant evidence, not a positive-only test", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "dl-invariant-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, "src"));
  await writeFile(join(cwd, "src/engine.rs"),
    "enum State { A, B }\nfn run() { loop { match state { _ => {} } } }\n");
  const risk = await invariantRisk({ root: cwd }, ["src/engine.rs"]);
  assert.deepEqual(risk, [{ path: "src/engine.rs", classes: ["state machine"],
    obligations: ["terminal_state_absorption"], evidence: "heuristic" }]);
  assert.ok(invariantRequirement(risk, []));
  const positive = { status: "PASS", coverage: { type: "functional", paths: ["src/engine.rs"], invariants: [] } };
  assert.ok(invariantRequirement(risk, [positive]), "positive-only tests cannot clear the requirement");
  const unrelated = { status: "PASS", coverage: { type: "functional", paths: ["src/engine.rs"],
    invariants: ["queue_occupancy"], obligations: { queue_occupancy: "queue_occupancy" },
    execution: { passedNames: ["queue_occupancy"] } } };
  assert.ok(invariantRequirement(risk, [unrelated]), "an unrelated obligation cannot clear the risk");
  const bound = { status: "PASS", coverage: { type: "functional", paths: ["src/engine.rs"],
    invariants: ["terminal_state_is_absorbing"],
    obligations: { terminal_state_absorption: "terminal_state_is_absorbing" },
    execution: { passedNames: ["terminal_state_is_absorbing"] } } };
  assert.equal(invariantRequirement(risk, [bound]), undefined);

  const step = { type: "invariant", scope: ["src/engine.rs"], argv: ["cargo", "test"],
    invariants: ["terminal_state_is_absorbing"],
    obligations: { terminal_state_absorption: "terminal_state_is_absorbing" } };
  const observed = { status: "PASS" };
  bindInvariantEvidence(observed, step, { passed: 1, incomplete: false,
    passedNames: ["terminal_state_is_absorbing"] });
  assert.equal(observed.status, "PASS");
  assert.deepEqual(observed.coverage.obligations,
    { terminal_state_absorption: "terminal_state_is_absorbing" });
  const missing = { status: "PASS" };
  bindInvariantEvidence(missing, step, { passed: 3, incomplete: false, passedNames: ["tests::happy_path"] });
  assert.equal(missing.status, "NOT VERIFIED");
});

test("cross-file state and queue risks are classified from bounded Rust summaries", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "dl-cross-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, "src"));
  await writeFile(join(cwd, "src/state.rs"), "enum Phase { Ready, Done }\n");
  await writeFile(join(cwd, "src/engine.rs"),
    "impl Engine {\n  fn advance(&mut self) {\n    match self.phase { Phase::Ready => {} Phase::Done => {} }\n  }\n}\n");
  const state = await invariantRisk({ root: cwd }, ["src/state.rs", "src/engine.rs"]);
  assert.deepEqual(state, [{ path: "src/engine.rs", classes: ["state machine"],
    obligations: ["terminal_state_absorption"], evidence: "cross-file" }]);

  await writeFile(join(cwd, "src/queue.rs"),
    "impl Queue {\n  fn offer(&mut self) { self.try_send(1); }\n  fn take(&mut self) { self.try_recv(); }\n  fn used(&self) -> usize { self.high_water }\n}\n");
  const queue = await invariantRisk({ root: cwd }, ["src/queue.rs"]);
  assert.deepEqual(queue, [{ path: "src/queue.rs", classes: ["queue occupancy"],
    obligations: ["queue_occupancy"], evidence: "heuristic" }]);

  const unrelated = await invariantRisk({ root: cwd }, ["src/state.rs"]);
  assert.deepEqual(unrelated, [], "an enum definition alone is not a state machine risk");
});

test("verification scope distinguishes unchanged checkout from changed mission", () => {
  assert.equal(verificationKind({}, "hash", []), "UNCHANGED_CHECKOUT");
  assert.equal(verificationKind({ baselineCapture: true }, "hash", []), "BASELINE_CAPTURE");
  assert.equal(verificationKind({}, "hash", ["src/app.rs"]), "CHANGED_SCOPE");
  assert.equal(verificationKind({}, undefined, []), "UNAVAILABLE");
});

test("a measured sweep without the approved growth limit cannot discharge an algorithmic risk", async () => {
  const { algorithmicCoverage } = await import("../plugins/deadlion/omp/gate.mjs");
  const step = {scope:["src/a.rs"],findings:["finding"],dimension:"n"};
  const scaling = {status:"MEASURED",correctness:"VERIFIED",complete:true,choice:"candidate",
    settings:{dimensions:{n:[1,2,4]},distributions:["uniform"],growth_limits:[
      {implementation:"candidate",metric:"wall_ns",from:{n:1},to:{n:4},max_ratio:4}]},
    rows:[1,2,4].map(n=>({phase:"confirmation",distribution:"uniform",implementation:"candidate",dimensions:{n},wall_ns:n})),checks:[]};
  const result = {status:"PASS",coverage:{paths:["src/a.rs"]},data:{status:"VERIFIED",scaling}};
  assert.equal(algorithmicCoverage(result,step).resolution,"NOT VERIFIED");
  scaling.checks.push({status:"VERIFIED",implementation:"candidate",distribution:"uniform",metric:"wall_ns",from:{n:1},to:{n:4},max_ratio:4,interval:[3.8,4]});
  assert.equal(algorithmicCoverage(result,step).resolution,"VERIFIED");
  assert.equal(algorithmicCoverage(result,{...step,scope:["src/b.rs"]}).resolution,"NOT VERIFIED");
});


test("growth evidence must isolate its dimension in every approved distribution", async () => {
  const {algorithmicCoverage}=await import("../plugins/deadlion/omp/gate.mjs");
  const limit={implementation:"candidate",metric:"wall_ns",from:{n:1,q:1},to:{n:4,q:4},max_ratio:4};
  const scaling={status:"MEASURED",correctness:"VERIFIED",complete:true,choice:"candidate",
    settings:{dimensions:{n:[1,2,4],q:[1,2,4]},distributions:["uniform","skew"],growth_limits:[limit]},
    rows:[1,2,4].map(n=>({phase:"confirmation",distribution:"uniform",implementation:"candidate",dimensions:{n,q:n},wall_ns:n})),
    checks:[{...limit,status:"VERIFIED",distribution:"uniform",interval:[3,4]}]};
  const result={status:"PASS",coverage:{paths:["src/a.rs"]},data:{status:"VERIFIED",scaling}};
  const step={scope:["src/a.rs"],findings:["risk"],dimension:"n"};
  assert.equal(algorithmicCoverage(result,step).resolution,"NOT VERIFIED");
  limit.to.q=1;
  scaling.rows.forEach(row=>row.dimensions.q=1);
  assert.equal(algorithmicCoverage(result,step).resolution,"NOT VERIFIED");
  scaling.rows.push(...scaling.rows.map(row=>({...row,distribution:"skew"})));
  scaling.checks.push({...scaling.checks[0],distribution:"skew"});
  assert.equal(algorithmicCoverage(result,step).resolution,"VERIFIED");
});

test("cross-file findings bind all witnesses and do not collapse collections", () => {
  const task={root:"/project",mode:"Standard",route:{mode:"Standard"}};
  const area=[{path:"src/helper.rs",component:"src"}];
  const report={name:"dl-analyze",data:{diagnostics:["a","b"].map(collection=>({
    file:"/project/src/event.rs",related_files:["/project/src/event.rs","/project/src/helper.rs"],
    rule:"dl-rust-cross-function-rebuild",symbol:"on_event",source:"call-paths",category:"algorithmic",
    evidenceLevel:"HEURISTIC",growth:{operation:"rebuild",collection,boundary:"callback"}}))}};
  const risks=escalateAlgorithmic(task,[report],area);
  assert.equal(risks.length,2);
  assert.notEqual(risks[0].id,risks[1].id);
  const partial={status:"PASS",coverage:{type:"algorithmic",paths:["src/event.rs"],
    findings:[risks[0].id],dimension:"n",resolution:"VERIFIED"}};
  assert.equal(algorithmicDisposition(task,"NOT APPLICABLE",[partial]).length,2);
  partial.coverage.paths.push("src/helper.rs");
  assert.equal(algorithmicDisposition(task,"NOT APPLICABLE",[partial]).length,1);
});
