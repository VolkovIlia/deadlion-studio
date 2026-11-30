import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import performance from "../plugins/deadlion/omp/performance.mjs";
import evolution from "../plugins/deadlion/omp/evolution.mjs";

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
