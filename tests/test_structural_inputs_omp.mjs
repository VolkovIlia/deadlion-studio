import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import test from "node:test";
import { saveCheckpointBytes } from "../plugins/deadlion/omp/candidate-bundle.mjs";
import { digest, save, snapshot } from "../plugins/deadlion/omp/evidence.mjs";
import { withFrozenInputs } from "../plugins/deadlion/omp/structural-inputs.mjs";

const committed = Buffer.from([47, 47, 0xff, 13, 10]);
const dirty = Buffer.from("let original = true;\r\n");
const untracked = Buffer.from("<script setup>\r\n</script>\r\n");
const identity = tree => digest(JSON.stringify(tree));

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), "dl-frozen-inputs-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = join(home, "work");
  const directory = join(home, "origin");
  await mkdir(root);
  const git = (...args) => execFileSync("git", ["-C", root, ...args]);
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  await writeFile(join(root, "old.js"), committed);
  await writeFile(join(root, "dirty.js"), "before campaign\n");
  await symlink("dirty.js", join(root, "link.js"));
  git("add", "-A");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
  await writeFile(join(root, "dirty.js"), dirty);
  await writeFile(join(root, "new.vue"), untracked);
  const baseline = await snapshot(root);
  const task = { root, directory, baselineHash: identity(baseline), base: baseline.base, refactor: { id: "T1" } };
  const freeze = (paths, action, options = {}) => withFrozenInputs(task, baseline, paths, options, action);
  return { home, task, baseline, freeze, git };
}

async function expectBytes(file, expected) {
  assert.ok(isAbsolute(file));
  const rows = JSON.parse(await readFile(file));
  assert.deepEqual(rows.map(row => row.path), Object.keys(expected));
  for (const { path, blob, sha256 } of rows) {
    assert.ok(isAbsolute(blob));
    assert.ok((await lstat(blob)).isFile());
    assert.deepEqual(await readFile(blob), expected[path]);
    assert.equal(sha256, digest(expected[path]));
  }
  return file;
}

test("milestone uses only requested checkpoint digests, not HEAD or the checkout", async t => {
  const { task, baseline, freeze } = await fixture(t);
  await saveCheckpointBytes(task.directory, task.root, baseline, ["dirty.js", "new.vue"]);
  await unlink(join(task.directory, "checkpoint-bytes", "blobs", digest(untracked)));
  await writeFile(join(task.root, "dirty.js"), "candidate\n");
  const file = await freeze(["dirty.js"], path => expectBytes(path, { "dirty.js": dirty }));
  await assert.rejects(lstat(file), { code: "ENOENT" });
  await assert.rejects(freeze(["new.vue"], assert.fail), /new\.vue/);
  // A committed original is not a substitute for a missing milestone checkpoint.
  await assert.rejects(freeze(["old.js"], assert.fail), /old\.js/);
});

test("rejects corrupt and symlinked checkpoint blobs, including symlink directories", async t => {
  const { task, baseline, freeze } = await fixture(t);
  await saveCheckpointBytes(task.directory, task.root, baseline, ["dirty.js"]);
  const dir = join(task.directory, "checkpoint-bytes", "blobs");
  const hash = digest(dirty);
  await writeFile(join(dir, hash), "changed");
  await assert.rejects(freeze(["dirty.js"], assert.fail), /digest|hash/i);
  await unlink(join(dir, hash));
  await symlink(join(task.root, "dirty.js"), join(dir, hash));
  await assert.rejects(freeze(["dirty.js"], assert.fail), /symlink|unsafe/i);
  await rm(dir, { recursive: true });
  await writeFile(join(task.root, hash), dirty);
  await symlink(task.root, dir);
  await assert.rejects(freeze(["dirty.js"], assert.fail), /symlink|unsafe/i);
});

test("requires the registered snapshot and a safe regular original path", async t => {
  const { task, baseline, freeze } = await fixture(t);
  for (const path of ["link.js", "absent.js", "../dirty.js", "./dirty.js", ".git/config", "/dirty.js"])
    await assert.rejects(freeze([path], assert.fail), /path|regular/i);
  const changed = { ...baseline, files: {} };
  await assert.rejects(withFrozenInputs(task, changed, [], {}, assert.fail), /baseline/i);
  const wrong = { ...baseline, root: task.directory };
  await assert.rejects(withFrozenInputs({ ...task, baselineHash: identity(wrong) }, wrong, [], {}, assert.fail), /root|baseline/i);
  task.refactor.step = { scope: ["dirty.js"] };
  await assert.rejects(freeze(["old.js"], assert.fail), /scope/i);
});

async function finalTask(ctx) {
  const { home, task, baseline } = ctx;
  const accepted = join(home, "accepted");
  await saveCheckpointBytes(accepted, task.root, baseline, ["new.vue", "dirty.js"]);
  delete task.refactor;
  Object.assign(task, { refactorFinal: join(home, "campaign"), missionId: "campaign" });
  await save(join(task.refactorFinal, "plan-state.json"), { id: task.missionId, root: task.root,
    baseline: task.baselineHash, results: { T1: { task: "accepted", receipt: join(accepted, "gate-test.json"), paths: ["new.vue", "dirty.js"] } } });
  return accepted;
}

test("final resolves raw original Git bytes and accepted before-bytes, including originally untracked files", async t => {
  const ctx = await fixture(t);
  const { task, freeze, git } = ctx;
  await finalTask(ctx);
  for (const path of ["new.vue", "dirty.js", "old.js"]) await writeFile(join(task.root, path), "replacement\n");
  git("add", "-A");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "later revision");
  const expected = { "old.js": committed, "dirty.js": dirty, "new.vue": untracked };
  let manifest;
  await assert.rejects(freeze(Object.keys(expected), async file => {
    manifest = await expectBytes(file, expected);
    throw new Error("consumer failed");
  }), /consumer failed/);
  await assert.rejects(lstat(manifest), { code: "ENOENT" });
});

test("final refuses unavailable dirty originals even when the current bytes still match", async t => {
  const ctx = await fixture(t);
  const accepted = await finalTask(ctx);
  await rm(join(accepted, "checkpoint-bytes"), { recursive: true });
  for (const path of ["new.vue", "dirty.js"])
    await assert.rejects(ctx.freeze([path], assert.fail), new RegExp(path));
});

test("enforces cancellation, time and aggregate frozen byte limits before analysis", async t => {
  const { task, baseline, freeze } = await fixture(t);
  await saveCheckpointBytes(task.directory, task.root, baseline, ["new.vue", "dirty.js"]);
  const paths = ["new.vue", "dirty.js"];
  await assert.rejects(freeze(paths, assert.fail, { signal: AbortSignal.abort() }), /cancel|abort/i);
  await assert.rejects(freeze(paths, assert.fail, { timeout: 0 }), /budget|timeout/i);
  await assert.rejects(freeze(paths, assert.fail, { maxBytes: dirty.length + untracked.length - 1 }), /limit|budget/i);
});

test("refuses a scratch directory inside the candidate", async t => {
  const {task,freeze} = await fixture(t);
  const prior = process.env.TMPDIR;
  process.env.TMPDIR = task.root;
  try { await assert.rejects(freeze(["dirty.js"],assert.fail),/outside the working checkout/); }
  finally { if (prior === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = prior; }
});

test("a Git fallback requires the original path, not a different file or symlink with identical bytes", async t => {
  const ctx = await fixture(t);
  const { task, baseline, freeze } = ctx;
  await writeFile(join(task.root, "copy.js"), committed);
  await unlink(join(task.root, "link.js"));
  await writeFile(join(task.root, "link.js"), "dirty.js");
  Object.assign(baseline, await snapshot(task.root));
  task.baselineHash = identity(baseline);
  await finalTask(ctx);
  await assert.rejects(freeze(["copy.js", "old.js"], assert.fail), /copy\.js/);
  await assert.rejects(freeze(["link.js"], assert.fail), /link\.js/);
});
