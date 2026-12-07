import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { digest, openTask, read, save, snapshot, toolIdentity } from "../plugins/deadlion/omp/evidence.mjs";
import { missingVerifier, pluginDir, verifierMoved } from "../plugins/deadlion/omp/runtime.mjs";
import { exhausted, executionLimits, migrateExecution, updateBudget } from "../plugins/deadlion/omp/execution.mjs";
import { recoveryContext, recoveryDecision } from "../plugins/deadlion/omp/recovery.mjs";
import { mergeDiagnostic, observedDiagnostic } from "../plugins/deadlion/omp/lsp.mjs";
import { lspObservation } from "../plugins/deadlion/omp/diagnostics.mjs";
import { activeRefactor, bindMilestone, refactorStatus, startRefactor } from "../plugins/deadlion/omp/refactor.mjs";
import { reservation, state } from "../plugins/deadlion/omp/refactor-state.mjs";
import { parsePlan, validateTechnicalRevision } from "../plugins/deadlion/omp/refactor-plan.mjs";
import { compatibility } from "../plugins/deadlion/omp/omp-compat.mjs";
import { campaignPlanPath } from "../plugins/deadlion/omp/task-verification.mjs";
import { EngineeringSession } from "../plugins/deadlion/omp/performance.mjs";
import { verify, verifyToolInputs } from "../plugins/deadlion/omp/gate.mjs";
import { blockerInputs } from "../plugins/deadlion/omp/blocker-inputs.mjs";
import { protectedInputChanges } from "../plugins/deadlion/omp/input-diff.mjs";
import { reconsiderDeferred } from "../plugins/deadlion/omp/deferred-inputs.mjs";

async function structuralFixture(t) {
  const fixture = await mkdtemp(join(tmpdir(), "deadlion-structural-"));
  const directory = join(fixture, "source");
  await mkdir(directory);
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(fixture, "state");
  t.after(async () => {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
    await rm(fixture, { recursive: true, force: true });
  });
  const ctx = { cwd: directory };
  const git = (...args) => execFileSync("git", args, { cwd: directory });
  git("init", "-q");
  await writeFile(join(directory, "module.py"), "answer = 42\n");
  await writeFile(join(directory, "plan.md"), "Status: active\n\n### T1: Change\n" +
    "Files: module.py\nChange: Refactor\nTest: Preserve behavior\nVerify: Run check\nDepends: —\n");
  git("add", ".");
  git("-c", "user.name=Smoke", "-c", "user.email=smoke@fixture", "commit", "-qm", "fixture");
  return ctx;
}

test("unknown OMP versions use active lifecycle evidence without inheriting untested capabilities", () => {
  const unknownVersion = compatibility("omp/19.3.0");
  assert.equal(unknownVersion.lifecycle, "NOT VERIFIED");
  assert.equal(compatibility("omp/19.3.0", true).lifecycle, "API PRESENT");
  assert.equal(compatibility("omp/19.3.0", true).core, "NOT VERIFIED");
  assert.equal(compatibility("omp/19.3.0", true).rpc, "NOT VERIFIED");
  assert.equal(compatibility("omp/19.2.1", false).lifecycle, "NOT VERIFIED");
});

test("campaign accepts the documented plan alias and reports the missing milestone field", () => {
  assert.equal(campaignPlanPath({ action: "campaign", plan: "reports/campaign.md" }), "reports/campaign.md");
  assert.equal(campaignPlanPath({ action: "campaign", path: "reports/path.md", plan: "reports/plan.md" }), "reports/path.md");
  assert.throws(() => parsePlan("Status: active\n\n### T1: Change\nFiles: module.py\nChange: Refactor\nTest: Preserve behavior\nDepends: —\n"),
    /Milestone T1: missing required field: Verify/);
});

test("an OMP upgrade neither requalifies a task nor rewrites its baseline", async t => {
  const ctx = await structuralFixture(t);
  const task = await openTask(ctx, "Refactor module.");
  await verifyToolInputs(task, {});
  const baseline = await read(join(task.directory, "baseline.json"));
  // A task persisted by an older verifier pinned the runtime version and binary.
  task.tools = { ...task.tools, omp: "omp/19.3.0",
    tools: { ...task.tools.tools, omp: { status: "installed", path: "/opt/omp/19.3.0", identity: [1, 2, 3, 4] } } };
  delete task.tools.configs;
  delete task.tools.protected;
  const before = JSON.stringify(task.tools);
  await verifyToolInputs(task, {});
  assert.notEqual(JSON.stringify(task.tools), before);
  assert.notEqual(task.tools.omp, "omp/19.3.0");
  assert.equal(task.tools.tools.omp, undefined);
  assert.equal(task.inputRevisions, undefined);
  assert.deepEqual(await read(join(task.directory, "baseline.json")), baseline);
});

test("a newly installed analyzer adds capability without requalification", async t => {
  const ctx = await structuralFixture(t);
  const task = await openTask(ctx, "Refactor module.");
  await verifyToolInputs(task, {});
  const name = Object.keys(task.tools.tools ?? {}).find(tool => tool !== "omp" && task.tools.tools[tool].status !== "unavailable");
  assert.ok(name, "the fixture exposes an installed analyzer");
  task.tools = { ...task.tools, tools: { ...task.tools.tools, [name]: { status: "unavailable", path: null } } };
  const baseline = task.baselineHash;
  await verifyToolInputs(task, {});
  assert.equal(task.inputRevisions.at(-1).cause, "newly available analyzer: " + name);
  assert.notEqual(task.tools.tools[name].status, "unavailable");
  assert.equal(task.baselineHash, baseline);
});

test("a changed analyzer identity is re-pinned without requalification", async t => {
  const ctx = await structuralFixture(t);
  const task = await openTask(ctx, "Refactor module.");
  await verifyToolInputs(task, {});
  const name = Object.keys(task.tools.tools ?? {}).find(tool => tool !== "omp" && tool !== "python3" &&
    task.tools.tools[tool].status !== "unavailable");
  assert.ok(name, "the fixture exposes an installed analyzer");
  const current = task.tools.tools[name];
  task.tools = { ...task.tools, tools: { ...task.tools.tools,
    [name]: { ...current, identity: [...(current.identity ?? []), 99] } } };
  const baseline = task.baselineHash;
  await verifyToolInputs(task, {});
  assert.equal(task.inputRevisions.at(-1).cause, "analyzer identity re-pinned automatically: " + name);
  assert.equal(task.baselineHash, baseline);
});

test("a verifier core change still requires operator requalification", async t => {
  const ctx = await structuralFixture(t);
  const task = await openTask(ctx, "Refactor module.");
  task.tools = { ...task.tools, core: "stale" };
  await assert.rejects(verifyToolInputs(task, {}), error =>
    error.message.includes("Deadlion Core") && /requalify [0-9a-f]{64}/.test(error.message));
  assert.equal(task.inputRevisions, undefined);
});

test("an input challenge survives Continue and restart without dispatching repair", async t => {
  const ctx = await structuralFixture(t);
  const branch = [];
  ctx.sessionManager = { getSessionId: () => "owner", getBranch: () => branch };
  const pi = { appendEntry(customType, data) { branch.push({type:"custom", customType, data}); } };
  const controller = new EngineeringSession(pi);
  const task = await controller.createTask(ctx, "Fix module.");
  task.tools.core = "previous-core";
  await save(join(task.directory, "task.json"), task);
  controller.tasks.set("owner", task);
  const baseline = task.baselineHash;
  const report = await controller.fullCheck(task);
  assert.equal(task.state, "AWAITING_APPROVAL");
  const challenge = report.failures.find(check => check.requalification)?.requalification;
  assert.match(challenge, /^[0-9a-f]{64}$/);
  for (const session of [controller, new EngineeringSession(pi)]) {
    const response = await session.before_agent_start({prompt:"Continue, I approve"}, ctx);
    assert.match(response.message.content, /AWAITING_APPROVAL · NOT VERIFIED/);
    assert.equal(response.message.content.split("/deadlion requalify ").length, 2);
    assert.equal(await session.session_stop({}, ctx), undefined);
    assert.equal((await session.tool_call({toolName:"write",input:{}}, ctx))?.block, true);
    const saved = await read(join(task.directory, "task.json"));
    assert.deepEqual(saved.receipts, [report.receipt]);
    assert.equal(saved.state, "AWAITING_APPROVAL");
    assert.equal(saved.baselineHash, baseline);
    assert.equal(saved.corrections, 0);
    assert.equal(saved.recovery?.pending, undefined);
    await session.session_shutdown({}, ctx);
  }
});

test("unchanged implementation is not delivered as a verified change", async t => {
  const ctx = await structuralFixture(t);
  const c = new EngineeringSession({});
  const task = await openTask(ctx, "Implement the requested revision");
  c.tasks.set(ctx.cwd, task);
  await c.session_stop({}, ctx);
  assert.notEqual(task.state, "VERIFIED");
  assert.equal(task.last.receiptScope.kind, "UNCHANGED_CHECKOUT");
  assert.equal(task.last.executedRequiredChecks, 0);
  assert.deepEqual(task.last.coveredPaths, []);
  assert.deepEqual(task.last.uncoveredPaths, []);
});

test("a replaced verifier directory asks for a restart instead of a Python error", () => {
  assert.equal(missingVerifier({ code: 1,
    stderr: `python3: can't open file '${pluginDir}/capabilities.py': [Errno 2] No such file or directory\n` }), true);
  assert.equal(missingVerifier({ code: 1, stderr: "project failure" }), false);
  assert.equal(missingVerifier({ code: 0, stderr: "" }), false);
  const error = verifierMoved();
  assert.equal(error.restartRequired, true);
  assert.match(error.message, /restart OMP/);
});

test("receipt identity binds verification inputs but not the OMP runtime", () => {
  const base = { core: "c", integration: "i", omp: "omp/19.3.0",
    inputs: { "oracle.txt": [1, 2, 3, 4] },
    tools: { ruff: { status: "installed", path: "/bin/ruff", identity: [1, 2, 3, 4] },
      omp: { status: "installed", path: "/bin/omp", identity: [5, 6, 7, 8] } } };
  assert.equal(toolIdentity({ ...base, omp: "omp/19.4.0" }), toolIdentity(base));
  assert.notEqual(toolIdentity({ ...base, inputs: { "oracle.txt": [9, 9, 9, 9] } }), toolIdentity(base));
  assert.notEqual(toolIdentity({ ...base, core: "other" }), toolIdentity(base));
});

test("changed LSP configuration requalifies the pinned input while retaining the mission baseline", async t => {
  const ctx = await structuralFixture(t);
  const task = await openTask(ctx, "Refactor module.");
  await verifyToolInputs(task, {});
  await mkdir(join(ctx.cwd, ".omp"));
  const config = join(ctx.cwd, ".omp", "lsp.json");
  await writeFile(config, '{"servers":{}}');
  await verifyToolInputs(task, {});
  assert.equal(task.inputRevisions.length, 1);
  assert.equal(task.inputRevisions[0].cause, "verifier toolchain or LSP configuration repair");
  assert.equal(task.inputRevisions[0].baselineHash, task.baselineHash);
  assert.ok(task.inputRevisions[0].changedInputs.some(path => path.endsWith("/.omp/lsp.json")));
});

test("protected verification inputs cannot be silently requalified", async t => {
  const ctx = await structuralFixture(t);
  await writeFile(join(ctx.cwd, "oracle.txt"), "original\n");
  const policyFile = join(ctx.cwd, "oracle-policy.json");
  await writeFile(policyFile, JSON.stringify({ verificationInputs: ["oracle.txt"] }));
  const previous = process.env.DL_ENGINEERING_POLICY;
  process.env.DL_ENGINEERING_POLICY = policyFile;
  t.after(() => previous === undefined ? delete process.env.DL_ENGINEERING_POLICY :
    process.env.DL_ENGINEERING_POLICY = previous);
  const task = await openTask(ctx, "Verify protected input.");
  await writeFile(join(ctx.cwd, "oracle.txt"), "changed\n");
  await assert.rejects(verifyToolInputs(task, {}), error =>
    error.message.includes("oracle.txt") && error.message.includes("requalification is blocked"));
  assert.equal(task.inputRevisions, undefined);
});

test("artifact evidence requires an exact scope, a stated requirement and an executable check", async t => {
  const ctx = await structuralFixture(t);
  const policyFile = join(ctx.cwd, "artifact-policy.json");
  const previous = process.env.DL_ENGINEERING_POLICY;
  t.after(() => previous === undefined ? delete process.env.DL_ENGINEERING_POLICY :
    process.env.DL_ENGINEERING_POLICY = previous);
  process.env.DL_ENGINEERING_POLICY = policyFile;
  const check = { name: "artifact", type: "artifact", scope: ["module.py"],
    argv: ["python3", "-c", "assert True"], requirement: "Validate module artifact." };
  await writeFile(policyFile, JSON.stringify({ checks: [{ ...check, requirement: undefined }] }));
  await assert.rejects(openTask(ctx, "Verify artifact."), /artifact checks require exact/);
  await writeFile(policyFile, JSON.stringify({ checks: [{ ...check, scope: ["."] }] }));
  await assert.rejects(openTask(ctx, "Verify artifact."), /artifact checks require exact/);
  await writeFile(policyFile, JSON.stringify({ checks: [{ ...check, argv: ["echo", "ok"] }] }));
  await assert.rejects(openTask(ctx, "Verify artifact."), /artifact checks require exact/);
  await writeFile(policyFile, JSON.stringify({ checks: [check] }));
  const task = await openTask(ctx, "Verify artifact.");
  assert.equal(task.policy.checks[0].requirement, check.requirement);
});

test("split test policy requires identical Cargo targets and working directory", async t => {
  const ctx = await structuralFixture(t);
  const policyFile = join(ctx.cwd, "split-policy.json");
  const previous = process.env.DL_ENGINEERING_POLICY;
  t.after(() => previous === undefined ? delete process.env.DL_ENGINEERING_POLICY :
    process.env.DL_ENGINEERING_POLICY = previous);
  process.env.DL_ENGINEERING_POLICY = policyFile;
  const base = { name: "normal", type: "functional", testGroup: "g", scope: ["module.py"],
    expectedSkipped: ["shared"], argv: ["cargo", "test", "--test", "first"] };
  const audit = { name: "audit", type: "functional", testGroup: "g", scope: ["module.py"],
    verifiesSkipped: ["shared"], argv: ["cargo", "test", "--test", "first", "--", "--ignored"] };
  await writeFile(policyFile, JSON.stringify({ checks: [base, { ...audit,
    argv: ["cargo", "test", "--test", "second", "--", "--ignored"] }] }));
  await assert.rejects(openTask(ctx, "Verify split suite."), /matching Cargo targets/);
  await writeFile(policyFile, JSON.stringify({ checks: [base, { ...audit, cwd: "other" }] }));
  await assert.rejects(openTask(ctx, "Verify split suite."), /working directory/);
  await writeFile(policyFile, JSON.stringify({ checks: [base, audit] }));
  const task = await openTask(ctx, "Verify split suite.");
  assert.deepEqual(task.policy.checks[1].argv, audit.argv);
});

test("campaign can capture an unchanged unborn Git snapshot without inventing a revision", async t => {
  const fixture = await mkdtemp(join(tmpdir(), "deadlion-unborn-campaign-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(fixture, "state");
  t.after(async () => {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
    await rm(fixture, { recursive: true, force: true });
  });
  const root = join(fixture, "source");
  await mkdir(root);
  execFileSync("git", ["init", "-q"], { cwd: root });
  const plan = "Status: approved\n\n### T1: Change\nFiles: module.py\nChange: Refactor\n" +
    "Test: Preserve behavior\nVerify: Run check\nDepends: —\n";
  await writeFile(join(root, "plan.md"), plan);
  await writeFile(join(root, "user.txt"), "preserve user content");
  await mkdir(join(root, ".performance", "example"), { recursive: true });
  await writeFile(join(root, ".performance", "example", "contract.json"), "{}");
  const task = await openTask({ cwd: root }, "Refactor module.");
  assert.equal(task.base, null);
  task.enforcement = true;
  const unavailable = await verify(task);
  assert.equal(unavailable.status, "NOT VERIFIED");
  assert.match(unavailable.failures[0].reason, /approved revision required/);
  const baseline = await read(join(task.directory, "baseline.json"));
  await writeFile(join(root, "user.txt"), "changed");
  await assert.rejects(startRefactor({ cwd: root }, "plan.md", task), /checkout changed/);
  await writeFile(join(root, "user.txt"), "preserve user content");
  await startRefactor({ cwd: root }, "plan.md", task);
  const campaign = await activeRefactor(root);
  const global = await read(join(campaign.directory, "global.json"));
  assert.equal(global.baseline.base, null);
  assert.equal(global.trackedPatch, null);
  assert.equal(campaign.current.baseline, task.baselineHash);
  assert.deepEqual(global.baseline, baseline);
  assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).includes("?? user.txt"), true);
});

test("only a changed recorded blocker reactivates an eligible deferred milestone", async t => {
  const ctx = await structuralFixture(t);
  const directory = join(ctx.cwd, "..", "campaign");
  const task = { policy: { checks: [{ name: "suite", argv: ["python3", "-c", "read()", "settings.txt"] }] },
    last: { failures: [{ name: "plan: suite", reason: "No such file: settings.txt" }] } };
  let tree = await snapshot(ctx.cwd);
  const observed = blockerInputs(task, tree);
  assert.deepEqual(observed, { inputs: { "settings.txt": null }, tools: {} });
  const blocker = { record: "deferrals/original.json", ...observed };
  const current = { id: "campaign", root: ctx.cwd, status: "ACTIVE", checkpoint: digest(JSON.stringify(tree)), results: {},
    steps: { T1: { id: "T1", depends: [] }, T2: { id: "T2", depends: [] },
      T3: { id: "T3", depends: ["T1"] } },
    milestones: { T1: "DEFERRED", T2: "CANCELLED", T3: "DEFERRED" }, blockers: { T1: blocker, T2: blocker, T3: blocker } };
  await save(state(directory), current);
  await reconsiderDeferred(directory, ctx.cwd);
  await writeFile(join(ctx.cwd, "other.txt"), "unrelated");
  tree = await snapshot(ctx.cwd);
  current.checkpoint = digest(JSON.stringify(tree));
  await save(state(directory), current);
  await reconsiderDeferred(directory, ctx.cwd);
  assert.equal((await read(state(directory))).milestones.T1, "DEFERRED");
  await writeFile(join(ctx.cwd, "settings.txt"), "fixed");
  tree = await snapshot(ctx.cwd);
  current.checkpoint = digest(JSON.stringify(tree));
  await save(state(directory), current);
  await reconsiderDeferred(directory, ctx.cwd);
  const next = await read(state(directory));
  assert.deepEqual(next.milestones, { T1: "READY", T2: "CANCELLED", T3: "DEFERRED" });
  assert.deepEqual(next.blockers.T1, blocker);
  await assert.rejects(reconsiderDeferred(directory, ctx.cwd, AbortSignal.abort()), /CANCELLED/);
});

test("missing check inputs are recorded relative to the check working directory", () => {
  const task = { policy: { checks: [
    { name: "suite", cwd: "worker", argv: ["python3", "-c", "read()", "settings.txt"] },
  ] }, last: { failures: [{ name: "plan: suite", reason: "No such file: settings.txt" }] } };
  assert.deepEqual(blockerInputs(task, { files: {} }).inputs, { "worker/settings.txt": null });
  task.policy.checks[0].argv[3] = "../other.txt";
  task.last.failures[0].reason = "No such file: ../other.txt";
  assert.deepEqual(blockerInputs(task, { files: {} }).inputs, {});
});

async function scanProbe(t, root) {
  const bin = join(root, "..", "bin");
  await mkdir(bin);
  // Only delay the structural analyzer; every invocation still delegates to the real Python.
  await writeFile(join(bin, "python3"), `#!/bin/sh
for arg do
  case "$arg" in */structural.py)
    bin=\${0%/*}
    read -r phase delay < "$bin/phase" || exit 1
    echo "$phase" >> "$bin/scans"
    if [ "$delay" != 0 ]; then sleep "$delay"; fi
    break ;;
  esac
done
PATH=\${PATH#*:} exec python3 "$@"
`, { mode: 0o700 });
  const previous = process.env.PATH;
  process.env.PATH = bin + delimiter + previous;
  t.after(() => { process.env.PATH = previous; });
  return {
    phase: (name, seconds = 0) => writeFile(join(bin, "phase"), `${name} ${seconds}\n`),
    scans: () => readFile(join(bin, "scans"), "utf8"),
  };
}

async function checkReportBudget(ctx, campaign, file, probe) {
  const next = await read(file);
  const report = () => refactorStatus(ctx, true);
  await probe.phase("report");
  assert.match(await report(), /SLOC 1 → 1\b/);
  next.execution.analysisMs = 500;
  await save(file, next);
  await probe.phase("limited-report", 3);
  assert.match(await report(), /NOT MEASURED/);
  const issue = async () => (await read(join(campaign.directory, "comparison.json"))).structureIssue;
  assert.equal(await issue(), "analysis timeout");
  next.execution.analysisMs = 0;
  await save(file, next);
  await probe.phase("exhausted-report");
  assert.match(await report(), /NOT MEASURED/);
  assert.equal(await issue(), "analysis budget exhausted");

  const receipt = join(campaign.directory, "final-gate.json");
  const evidence = { source: next.checkpoint, checks: [{ name: "structural ratchet", data: { sloc: 42, projects: {} } }] };
  await save(receipt, evidence);
  await save(join(campaign.directory, "final-receipt.json"), { receipt, receiptHash: digest(JSON.stringify(evidence)) });
  assert.match(await report(), /→ 42/);
}

test("campaign scans use the configured operation deadline and the remaining shared budget", async t => {
  const ctx = await structuralFixture(t);
  const approved = join(process.env.XDG_STATE_HOME, "..", "scan-policy.json");
  const previous = process.env.DL_ENGINEERING_POLICY;
  await writeFile(approved, JSON.stringify({ operationSeconds: 30, testsScope: ["module.py"], tests: ["python3", "-I", "-c",
    "from pathlib import Path; assert 'answer' in Path('module.py').read_text()"] }));
  process.env.DL_ENGINEERING_POLICY = approved;
  t.after(() => { if (previous === undefined) delete process.env.DL_ENGINEERING_POLICY; else process.env.DL_ENGINEERING_POLICY = previous; });
  const probe = await scanProbe(t, ctx.cwd);
  await probe.phase("not-started");
  const task = await openTask(ctx, "Refactor module.");
  updateBudget(task, "operationSeconds 1");

  task.analysisMs = 0;
  await assert.rejects(startRefactor(ctx, "plan.md", task), /analysis budget exhausted/);
  await assert.rejects(startRefactor(ctx, "plan.md", { ...task, analysisMs: null }, undefined, false, AbortSignal.abort()), /CANCELLED/);
  await probe.phase("operation", 3);
  task.analysisMs = null;
  await assert.rejects(startRefactor(ctx, "plan.md", task), /analysis timeout/);
  updateBudget(task, "operationSeconds 30");
  await probe.phase("start");
  await startRefactor(ctx, "plan.md", task);

  const campaign = await activeRefactor(ctx.cwd);
  const file = state(campaign.directory);
  const current = campaign.current;
  const child = await openTask(ctx, "Refactor module.");
  await probe.phase("exhausted-bind");
  current.execution.analysisMs = 0;
  await save(file, current);
  await assert.rejects(bindMilestone(ctx, "T1", child), /analysis budget exhausted/);
  await assert.rejects(read(reservation(campaign.directory)), { code: "ENOENT" });
  current.execution.analysisMs = 500;
  await save(file, current);
  await probe.phase("limited-bind", 3);
  await assert.rejects(bindMilestone(ctx, "T1", child), /analysis timeout/);
  assert.equal((await read(file)).execution.analysisMs, 0);
  await assert.rejects(read(reservation(campaign.directory)), { code: "ENOENT" });
  current.execution.analysisMs = 27000;
  await save(file, current);
  await probe.phase("bind");
  await bindMilestone(ctx, "T1", child);
  const remaining = (await read(file)).execution.analysisMs;
  assert.ok(remaining > 0 && remaining < 27000 && remaining === child.analysisMs);
  await checkReportBudget(ctx, campaign, file, probe);
  assert.deepEqual((await probe.scans()).trim().split("\n"),
    ["operation", "start", "limited-bind", "bind", "report", "limited-report"]);
});

test("rust-analyzer accepts only validated complete clean diagnostics", () => {
  const report = (text, details = {}, runtime = "omp/19.3.0") => lspObservation({
    toolName: "lsp", input: { action: "diagnostics", file: "src/lib.rs" },
    content: [{ type: "text", text }], details: { serverName: "rust-analyzer", success: true, ...details },
  }, runtime);
  assert.equal(report("OK").status, "INCONCLUSIVE");
  assert.equal(report("OK", { ready: false }).status, "INCONCLUSIVE");
  assert.equal(report("OK", { ready: true, complete: true, diagnosticsComplete: true }).status, "INCONCLUSIVE");
  assert.equal(report("OK", { serverName: "other-client" }, "omp/19.4.0").status, "INCONCLUSIVE");
  assert.equal(report("OK", {}, "omp/19.4.0").status, "INCONCLUSIVE");
  assert.equal(report("1 error\nsrc/lib.rs:1:1 mismatched types").status, "FAIL");
  assert.equal(report("OK", {}, null).status, "INCONCLUSIVE");
  assert.equal(report("OK", {}, "omp/19.2.1").status, "INCONCLUSIVE");
  assert.equal(report("OK\nunreported diagnostics still pending").status, "INCONCLUSIVE");
});

test("clearing a semantic failure requires a complete observation from the required server on one snapshot", async () => {
  const failed = mergeDiagnostic(undefined, { status: "FAIL", server: "pyright" });
  const report = { toolName: "lsp", input: { action: "diagnostics", file: "module.py" },
    content: [{ type: "text", text: "OK" }], details: { serverName: "pyright", success: true } };
  const pending = { task: "task", source: "original", file: report.input.file };
  const task = { id: pending.task };
  const raced = await observedDiagnostic(task, report, pending, async () => "changed");
  assert.equal(mergeDiagnostic(failed, raced), failed);

  const complete = await observedDiagnostic(task, report, pending, async () => "original");
  assert.equal(mergeDiagnostic(failed, { ...complete, server: "ruff" }), failed);
  assert.equal(mergeDiagnostic(failed, { ...complete, status: "INCONCLUSIVE" }), failed);
  const accepted = mergeDiagnostic(failed, complete);
  assert.equal(accepted.status, "PASS");
  assert.equal(accepted.sourceHash, "original");
  assert.deepEqual(accepted.requiredServers, ["pyright"]);
  assert.equal(accepted.required, true);
});

test("migration removes implicit limits and operator adjustments preserve evidence", () => {
  const original = { id: "task", started: 100, policy: { seconds: 2 }, deadline: 2100, analysisMs: 120000,
    maxCorrections: 2, baselineHash: "baseline", recovery: { recent: ["investigate"] } };
  migrateExecution(original);
  assert.equal(original.analysisMs, null);
  assert.equal(original.maxCorrections, null);
  assert.equal(exhausted(original, 2100), "wall-clock budget exhausted");
  updateBudget(original, "seconds 4", 2200);
  assert.equal(original.deadline, 6200);
  assert.equal(exhausted(original, 2200), undefined);
  updateBudget(original, "seconds unlimited", 3000);
  assert.equal(original.deadline, null);
  assert.deepEqual([original.id, original.baselineHash, original.recovery.recent[0]], ["task", "baseline", "investigate"]);
  assert.equal(original.budgetChanges.length, 2);
  assert.throws(() => executionLimits({ operationSeconds: -1 }), /Invalid limit/);
});

test("alternating evidence and source noise cannot repeatedly renew a failed strategy", () => {
  const task = {};
  let record;
  for (let n = 0; n < 8; n++) {
    const side = n % 2;
    record = recoveryDecision(task, { source: "random-" + n, confirmed: ["suite-" + side],
      failures: [{ name: "opposite-" + side, status: "FAIL", reason: "candidate rejected" }] });
  }
  assert.equal(record.progress, false);
  assert.equal(record.strategy, "DEFER");
});

test("an undelivered continuation does not consume newly observed progress", () => {
  const task = {};
  const failure = { source: "same", failures: [{ name: "suite", status: "FAIL", reason: "failed" }] };
  recoveryDecision(task, { ...failure, confirmed: ["one"] });
  const improved = { ...failure, confirmed: ["one", "two"] };
  assert.equal(recoveryDecision(task, improved, { dispatch: false }).progress, true);
  assert.equal(recoveryDecision(task, improved, { dispatch: false }).progress, true);
  assert.equal(task.recovery.occurrences[task.recovery.lastDecision.signature], 1);
});

test("native stop refusal dispatches an unused strategy and stops when alternatives are exhausted", async t => {
  const directory = await mkdtemp(join(tmpdir(), "deadlion-stop-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const controller = new EngineeringSession({});
  const ctx = { cwd: directory };
  const task = { id: "original", directory, corrections: 0, last: { status: "FAIL", source: "same",
    failures: [{ name: "functional test", status: "FAIL", reason: "assertion failed" }] } };
  controller.tasks.set(directory, task);
  const first = await controller.correction(task, {}, ctx);
  assert.equal(first.decision, "block");
  assert.match(first.reason, /INVESTIGATE/);
  assert.equal(task.corrections, 0);
  await recoveryContext(controller, { messages: [] }, ctx);
  assert.equal(task.corrections, 0);
  const retried = await controller.correction(task, {}, ctx);
  assert.match(retried.reason, /INVESTIGATE/);
  assert.equal(controller.blockingContinuations.has(directory), false);
  await recoveryContext(controller, { messages: [{ role: "custom", customType: "session-stop-continuation",
    content: first.reason }] }, ctx);
  assert.equal(task.corrections, 0);
  await recoveryContext(controller, { messages: [{ role: "custom", customType: "session-stop-continuation",
    content: retried.reason }] }, ctx);
  const second = await controller.correction(task, {}, ctx);
  assert.equal(second.decision, "block");
  assert.match(second.reason, /REPLACE/);
  await recoveryContext(controller, { messages: [{ role: "custom", customType: "session-stop-continuation",
    content: second.reason }] }, ctx);
  assert.equal(await controller.correction(task, {}, ctx), undefined);
  assert.equal(task.state, "INCOMPLETE");
  assert.equal(task.corrections, 2);

  const limited = { id: "limited", directory, corrections: 0, last: task.last };
  controller.blockingContinuations.set(directory, { task: limited.id, count: 8 });
  assert.equal(await controller.correction(limited, {}, ctx), undefined);
  assert.equal(limited.state, "INCOMPLETE");
  assert.match(limited.blocker, /no verified progress/);
  const next = { id: "next", directory, corrections: 0, last: task.last };
  assert.equal((await controller.correction(next, {}, ctx)).decision, "block");
});

test("cancelled or budget-limited recovery cannot dispatch a pending correction", async t => {
  const directory = await mkdtemp(join(tmpdir(), "deadlion-cancel-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const controller = new EngineeringSession({});
  const ctx = { cwd: directory };
  const last = { status: "FAIL", source: "same",
    failures: [{ name: "functional test", status: "FAIL", reason: "assertion failed" }] };
  const cancelled = { directory, corrections: 0, last };
  assert.equal(await controller.correction(cancelled, { signal: AbortSignal.abort() }, ctx), undefined);
  assert.equal(cancelled.state, "CANCELLED");
  assert.equal(cancelled.corrections, 0);

  const delayed = { id: "delayed", directory, corrections: 0, last };
  controller.tasks.set(directory, delayed);
  const pending = await controller.correction(delayed, {}, ctx);
  await controller.correction(delayed, { signal: AbortSignal.abort() }, ctx);
  await recoveryContext(controller, { messages: [{ role: "custom", customType: "session-stop-continuation",
    content: pending.reason }] }, ctx);
  assert.equal(delayed.state, "CANCELLED");
  assert.equal(delayed.corrections, 0);

  const capped = { id: "capped", directory, corrections: 1, maxCorrections: 1, last };
  assert.equal(await controller.correction(capped, {}, ctx), undefined);
  assert.equal(capped.state, "INCOMPLETE");
  assert.equal(capped.corrections, 1);
});

test("native recovery continues with verified progress but stops after eight unproductive dispatches", async t => {
  const directory = await mkdtemp(join(tmpdir(), "deadlion-progress-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const controller = new EngineeringSession({});
  const ctx = { cwd: directory };
  const task = { id: "progress", directory, corrections: 0 };
  controller.tasks.set(directory, task);

  for (let n = 0; n < 18; n++) {
    task.last = { status: "FAIL", source: `source-${n}`, confirmed: Array.from({ length: n }, (_, i) => `check-${i}`),
      failures: [{ name: `suite-${n}`, status: "FAIL", reason: "assertion failed" }] };
    const result = await controller.correction(task, {}, ctx);
    assert.equal(result.decision, "block");
    await recoveryContext(controller, { messages: [{ role: "custom", customType: "session-stop-continuation",
      content: result.reason }] }, ctx);
  }
  assert.equal(task.corrections, 18);
  assert.equal(controller.blockingContinuations.get(directory).count, 0);

  const stalled = { id: "stalled", directory, corrections: 0 };
  controller.tasks.set(directory, stalled);
  for (let n = 0; n < 9; n++) {
    stalled.last = { status: "FAIL", source: `stalled-${n}`, confirmed: [],
      failures: [{ name: `suite-${n}`, status: "FAIL", reason: "assertion failed" }] };
    const result = await controller.correction(stalled, {}, ctx);
    if (n === 8) {
      assert.equal(result, undefined);
      assert.equal(stalled.state, "INCOMPLETE");
      assert.match(stalled.blocker, /no verified progress/);
    } else {
      assert.equal(result.decision, "block");
      await recoveryContext(controller, { messages: [{ role: "custom", customType: "session-stop-continuation",
        content: result.reason }] }, ctx);
    }
  }
  assert.equal(stalled.corrections, 8);
});

test("technical plan revisions can add prerequisites while retaining approved checks and scopes", () => {
  const header = "# Mission\nGoal: Preserve expected behavior\nStatus: approved\n";
  const parent = "### T1: Compute\nFiles: compute\nDepends: —\nChange: Compute\nTest: Check result\nVerify: Run suite\nRequired: functional tests\n";
  const subs = "### T2: Kernel\nFiles: compute/kernel.py\nDepends: —\nChange: Extract kernel\nTest: Check math\nVerify: Run suite\n";
  const plan = (body, prefix = header) => ({ text: prefix + body, steps: parsePlan(prefix + body), results: {} });
  const initial = plan(parent);
  const next = parent.replace("Depends: —", "Depends: T2") + subs;
  assert.doesNotThrow(() => validateTechnicalRevision(initial, plan(next)));
  assert.throws(() => validateTechnicalRevision(initial, plan(next.replace("compute/kernel.py", "other/file.py"))), /scope/);
  assert.throws(() => validateTechnicalRevision(initial, plan(next.replace("Required: functional tests", "Advisory: Keep it fast"))), /requirements/);
  assert.throws(() => validateTechnicalRevision(initial, plan(next, header.replace("Preserve", "Remove"))), /goal/);
  assert.throws(() => validateTechnicalRevision({ ...initial, results: { T1: {} } }, plan(next)), /requirements/);
});

test("new approved missing command is reviewable but a replaced protected oracle is not", () => {
  const path = "/opt/bin/detekt", oracle = "/project/check.py";
  const before = {inputs:{[oracle]:"old"},protected:[oracle],approvedCommands:[{command:"detekt",cwd:"/project",path:null}]};
  const after = {inputs:{[oracle]:"changed",[path]:"new"},protected:[oracle,path],
    protectedArtifacts:[oracle],approvedCommands:[{command:"detekt",cwd:"/project",path}]};
  assert.deepEqual(protectedInputChanges(before,after,[oracle,path]),[oracle]);
  assert.deepEqual(protectedInputChanges(before,{...after,protectedArtifacts:[oracle,path]},[path]),[path]);
  assert.deepEqual(protectedInputChanges({...before,protected:[oracle,path]},after,[path]),[path]);
});

test("an arbitrary approved missing executable reactivates only its eligible milestone", async t => {
  const ctx = await structuralFixture(t);
  const directory = join(ctx.cwd,"..","campaign-command");
  const bin = join(ctx.cwd,"..","bin");
  await mkdir(bin);
  const previous = process.env.PATH;
  t.after(() => {process.env.PATH=previous;});
  const command="deadlion-fixture-missing-command";
  const tree = await snapshot(ctx.cwd);
  const task = {root:ctx.cwd,policy:{checks:[{name:"suite",argv:[command]}]},
    last:{failures:[{name:"plan: suite",reason:"spawn "+command+" ENOENT"}]}};
  const blocker={record:"deferrals/original.json",...blockerInputs(task,tree)};
  assert.deepEqual(blocker.commands,[{command,cwd:ctx.cwd}]);
  const current={id:"campaign",root:ctx.cwd,status:"ACTIVE",checkpoint:digest(JSON.stringify(tree)),
    steps:{T1:{id:"T1",depends:[]},T2:{id:"T2",depends:[]}},results:{},
    milestones:{T1:"DEFERRED",T2:"CANCELLED"},blockers:{T1:blocker,T2:blocker}};
  await save(state(directory),current);
  await reconsiderDeferred(directory,ctx.cwd);
  assert.equal((await read(state(directory))).milestones.T1,"DEFERRED");
  await writeFile(join(bin,command),"#!/bin/sh\nexit 0\n",{mode:0o700});
  process.env.PATH=bin+delimiter+previous;
  await reconsiderDeferred(directory,ctx.cwd);
  assert.deepEqual((await read(state(directory))).milestones,{T1:"READY",T2:"CANCELLED"});
});


test("legacy integration resumes after real home and custom profile configuration repairs", async t => {
  const ctx = await structuralFixture(t);
  const home = await mkdtemp(join(tmpdir(), "deadlion-profile-"));
  const old = Object.fromEntries(["HOME", "PI_CONFIG_DIR", "PI_CODING_AGENT_DIR"].map(key => [key, process.env[key]]));
  t.after(async () => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(home, { recursive: true, force: true });
  });
  const user = join(home, ".omp", "agent");
  const config = join(home, "custom-config");
  const profile = join(home, "custom-profile");
  Object.assign(process.env, { HOME: home, PI_CONFIG_DIR: config, PI_CODING_AGENT_DIR: profile });
  for (const dir of [user, join(config, "agent"), profile]) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "lsp.json"), '{"servers":{}}');
  }
  const task = await openTask(ctx, "Repair configuration without resetting the mission.");
  const baseline = await read(join(task.directory, "baseline.json"));
  const { id, baselineHash, analysisMs } = task;
  task.tools.integration = "legacy-integration";
  task.semantic = { "module.py": { status: "FAIL", sourceHash: "old" } };
  await writeFile(join(user, "lsp.json"), '{"servers":{"one":{}}}');
  await writeFile(join(config, "agent", "lsp.json"), '{"servers":{"two":{}}}');
  await rm(join(profile, "lsp.json"));
  const loaded = await verifyToolInputs(task, {});
  assert.notEqual(loaded.integration, "legacy-integration");
  assert.equal(task.tools.integration, "legacy-integration");
  assert.equal(task.id, id);
  assert.equal(task.baselineHash, baselineHash);
  assert.equal(task.analysisMs, analysisMs);
  assert.deepEqual(await read(join(task.directory, "baseline.json")), baseline);
  assert.equal(task.semantic["module.py"].required, true);
  assert.equal(task.semantic["module.py"].sourceHash, undefined);
  assert.deepEqual(new Set(task.inputRevisions.at(-1).changedInputs), new Set([
    join(user, "lsp.json"), join(config, "agent", "lsp.json"), join(profile, "lsp.json")
  ]));
  assert.equal(task.inputRevisions.at(-1).after.integration, loaded.integration);
  await verifyToolInputs(task, {});
  assert.equal(task.inputRevisions.length, 1);
});

test("missing benchmark input does not imply a measured performance regression",()=>{
  for (const leg of ["baseline","candidate"]) {
    const failure={name:"approved contracts",status:"NOT VERIFIED",failureKind:"BENCHMARK_INPUT",
      stage:"prepare",leg,reason:"expected regular relative input file: catalog_bench"};
    const result=recoveryDecision({}, {failures:[failure]}, {dispatch:false});
    assert.equal(result.cause,"BENCHMARK_SETUP");
    assert.equal(result.strategy,"INVESTIGATE");
  }
  assert.equal(recoveryDecision({}, {failures:[{name:"approved contracts",status:"NOT VERIFIED",
    reason:"expected regular relative input file: catalog_bench"}]}, {dispatch:false}).cause,"BENCHMARK_SETUP");
  const measured=recoveryDecision({}, {failures:[{name:"approved contracts",status:"FAIL",
    measuredRegression:true,reason:"candidate ratio exceeded approved limit"}]}, {dispatch:false});
  assert.equal(measured.cause,"PERFORMANCE_REGRESSION");
  assert.equal(measured.strategy,"RECONSIDER");
});
