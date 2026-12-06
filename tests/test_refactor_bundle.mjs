import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applicationTarget, assertRestoreProgress, captureEntries, checkRestoreTemps, classifyCandidatePaths, materialize, readBundle, replayMaterialization, saveBundle }
  from "../plugins/deadlion/omp/candidate-bundle.mjs";
import { changedBlockerTools } from "../plugins/deadlion/omp/deferred-inputs.mjs";
import { restoreCheckpointPaths } from "../plugins/deadlion/omp/refactor-candidates.mjs";
import { changes } from "../plugins/deadlion/omp/evidence.mjs";
import { digest, read, save, snapshot } from "../plugins/deadlion/omp/evidence.mjs";
import { applyCandidate, reintegrateCandidates, retryCandidate } from "../plugins/deadlion/omp/refactor-candidates.mjs";
import * as candidates from "../plugins/deadlion/omp/refactor-candidates.mjs";
import { state, withCampaignLock } from "../plugins/deadlion/omp/refactor-state.mjs";

const identity = files => digest(JSON.stringify(files));

async function repository(t) {
  const root = await mkdtemp(join(tmpdir(), "dl-bundle-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", root]);
  await writeFile(join(root, "text.txt"), "original\n");
  await writeFile(join(root, "binary.bin"), Buffer.from([0, 1, 0, 2]));
  await writeFile(join(root, "run.sh"), "#!/bin/sh\necho original\n");
  await chmod(join(root, "run.sh"), 0o755);
  await writeFile(join(root, "gone.txt"), "remove me\n");
  execFileSync("git", ["-C", root, "add", "-A"]);
  execFileSync("git", ["-C", root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit", "-qm", "base"]);
  return root;
}

const PATHS = ["text.txt", "binary.bin", "run.sh", "link", "gone.txt"];

test("candidate bundle round-trips bytes, modes, symlinks and deletions", async t => {
  const root = await repository(t);
  const base = await snapshot(root);
  const checkpoint = await captureEntries(root, base, PATHS);
  assert.deepEqual(checkpoint.entries.map(entry => [entry.path, entry.kind]),
    [["text.txt", "file"], ["binary.bin", "file"], ["run.sh", "file"], ["link", "deleted"],
      ["gone.txt", "file"]]);

  await writeFile(join(root, "text.txt"), "candidate\n");
  await writeFile(join(root, "binary.bin"), Buffer.from([0, 9, 0]));
  await writeFile(join(root, "run.sh"), "#!/bin/sh\necho candidate\n");
  await chmod(join(root, "run.sh"), 0o700);
  await symlink("text.txt", join(root, "link"));
  await unlink(join(root, "gone.txt"));
  const candidate = await snapshot(root);
  const captured = await captureEntries(root, candidate, PATHS);
  assert.deepEqual(captured.entries.map(entry => [entry.path, entry.kind]),
    [["text.txt", "file"], ["binary.bin", "file"], ["run.sh", "file"], ["link", "symlink"],
      ["gone.txt", "deleted"]]);
  assert.equal(captured.entries[3].target, "text.txt");
  assert.equal(captured.entries[2].mode & 0o777, 0o700);

  const directory = join(root, "..", "bundle-" + digest(root));
  const manifest = { schema: 1, milestone: "T1", task: "task", checkpoint: digest(JSON.stringify(base)),
    base, candidate, paths: PATHS, entries: captured.entries };
  await saveBundle(directory, manifest, captured.blobs);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bundle = await readBundle(directory);
  assert.equal(bundle.manifest.entries.length, PATHS.length);
  assert.deepEqual(bundle.blobs.get(captured.entries[1].sha256), Buffer.from([0, 9, 0]));

  await materialize(root, checkpoint.entries, checkpoint.blobs);
  const restored = await snapshot(root);
  assert.equal(identity(restored.files), identity(base.files));
  assert.equal((await stat(join(root, "run.sh"))).mode & 0o777, 0o755);
  assert.equal((await readFile(join(root, "text.txt"), "utf8")), "original\n");

  await materialize(root, bundle.manifest.entries, bundle.blobs);
  const reapplied = await snapshot(root);
  assert.equal(identity(reapplied.files), identity(candidate.files));
  assert.equal((await stat(join(root, "run.sh"))).mode & 0o777, 0o700);
});

test("a corrupt bundle is refused before it can restore anything", async t => {
  const root = await repository(t);
  const tree = await snapshot(root);
  const captured = await captureEntries(root, tree, ["text.txt"]);
  const directory = join(root, "..", "corrupt-" + digest(root));
  await saveBundle(directory, { schema: 1, entries: captured.entries, paths: ["text.txt"] }, captured.blobs);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const blob = join(directory, "blobs", captured.entries[0].sha256);
  await writeFile(blob, "tampered");
  await assert.rejects(readBundle(directory), /Candidate bundle is corrupt: text\.txt/);
  await rm(join(directory, "manifest.json"));
  await assert.rejects(readBundle(directory), /ENOENT/);
});

test("unsafe candidate paths are rejected", async t => {
  const root = await repository(t);
  const tree = await snapshot(root);
  for (const path of [".git/config", "../escape", "/etc/passwd", "a\\b", "./text.txt", ".", ".."])
    await assert.rejects(captureEntries(root, tree, [path]), /Unsafe candidate path/, path);
});

test("three-way candidate classification separates every checkout state", () => {
  const snapshotOf = files => ({ files });
  const base = snapshotOf({ changed: [null, [33188, "base"]], kept: [null, [33188, "kept"]],
    present: [null, [33188, "base"]], clashing: [null, [33188, "base"]] });
  const candidate = snapshotOf({ changed: [null, [33188, "candidate"]], kept: [null, [33188, "kept"]],
    present: [null, [33188, "candidate"]], clashing: [null, [33188, "candidate"]] });
  const current = snapshotOf({ changed: [null, [33188, "base"]], kept: [null, [33188, "kept"]],
    present: [null, [33188, "candidate"]], clashing: [null, [33188, "other"]] });
  assert.deepEqual(classifyCandidatePaths(base, candidate, current,
    ["changed", "kept", "present", "clashing"]), [
    { path: "changed", status: "APPLICABLE" },
    { path: "kept", status: "UNCHANGED" },
    { path: "present", status: "ALREADY_PRESENT" },
    { path: "clashing", status: "CONFLICT" },
  ]);
  assert.deepEqual(classifyCandidatePaths(base, candidate, current, ["missing"]),
    [{ path: "missing", status: "UNCHANGED" }]);
});

test("a deferred tool blocker reacts only to its own tool identity", () => {
  const blocker = { tools: {
    detekt: { status: "unavailable", path: null },
    ruff: { status: "installed", path: "/usr/bin/ruff", identity: [1, 2, 3, 4] },
  } };
  assert.deepEqual(changedBlockerTools(blocker, {
    detekt: { status: "unavailable", path: null },
    ruff: { status: "installed", path: "/usr/bin/ruff", identity: [1, 2, 3, 4] },
    "ast-grep": { status: "installed", path: "/usr/bin/ast-grep" },
  }), []);
  assert.deepEqual(changedBlockerTools(blocker, {
    detekt: { status: "installed", path: "/opt/bin/detekt" },
    ruff: { status: "installed", path: "/usr/bin/ruff", identity: [1, 2, 3, 4] },
  }), ["detekt"]);
  assert.deepEqual(changedBlockerTools({}, { detekt: { status: "unavailable" } }), []);
});

test("regular file restoration never follows a final-component symlink", async t => {
  const root = await repository(t);
  const base = await snapshot(root);
  const saved = await captureEntries(root, base, ["text.txt"]);
  const outside = join(root,"outside.txt");
  await writeFile(outside,"keep");
  await unlink(join(root,"text.txt"));
  await symlink(outside,join(root,"text.txt"));
  await materialize(root,saved.entries,saved.blobs);
  assert.equal(await readFile(outside,"utf8"),"keep");
  assert.equal(await readFile(join(root,"text.txt"),"utf8"),"original\n");
});

test("interrupted checkpoint restoration resumes only exact original/target rows", async t => {
  const root = await repository(t);
  const base = await snapshot(root);
  const paths = ["text.txt", "binary.bin", "new.txt"];
  const saved = await captureEntries(root, base, paths);
  await writeFile(join(root,"text.txt"),"candidate");
  await writeFile(join(root,"binary.bin"),Buffer.from([9]));
  await writeFile(join(root,"new.txt"),"new candidate");
  const candidate = await snapshot(root);
  const token = "12345678-1234-1234-1234-123456789abc";
  await checkRestoreTemps(root,saved.entries,token);
  await materialize(root,saved.entries.slice(0,1),saved.blobs,token);
  assertRestoreProgress(candidate,base,await snapshot(root),paths);
  await writeFile(join(root,"binary.bin"),Buffer.from([8]));
  assert.throws(() => assertRestoreProgress(candidate,base, { ...candidate,
    files:{...candidate.files,"binary.bin":[candidate.files["binary.bin"][0],[33188,"foreign"]]}}, paths), /Unexpected checkout edit/);
  await writeFile(join(root,"binary.bin"),Buffer.from([9]));
  const leftover = join(root,".deadlion-restore-"+token+"-"+digest("binary.bin").slice(0,16));
  await writeFile(leftover,"partial replacement");
  await assert.rejects(checkRestoreTemps(root,saved.entries,token), /Unexpected restoration temporary/);
  await checkRestoreTemps(root,saved.entries,token,true);
  assertRestoreProgress(candidate,base,await snapshot(root),paths);
  await materialize(root,saved.entries,saved.blobs,token);
  assert.equal(digest(JSON.stringify(await snapshot(root))),digest(JSON.stringify(base)));
  await materialize(root,saved.entries,saved.blobs,token);
  assert.equal(digest(JSON.stringify(await snapshot(root))),digest(JSON.stringify(base)));
});


test("journal replay is idempotent after interruption at every file boundary", async t=>{
  const root=await repository(t);
  const paths=["text.txt","binary.bin","run.sh","link","gone.txt"];
  const base=await snapshot(root);
  const original=await captureEntries(root,base,paths);
  await writeFile(join(root,"text.txt"),"candidate");
  await writeFile(join(root,"binary.bin"),Buffer.from([9,0,9]));
  await chmod(join(root,"run.sh"),0o700);
  await symlink("text.txt",join(root,"link"));
  await unlink(join(root,"gone.txt"));
  const candidate=await snapshot(root);
  const saved=await captureEntries(root,candidate,paths);
  await materialize(root,original.entries,original.blobs);
  // An independent milestone has changed an unrelated file.
  await writeFile(join(root,"independent.txt"),"verified independent work");
  const checkpoint=await snapshot(root);
  const target=applicationTarget(checkpoint,candidate,paths);
  const token="12345678-1234-1234-1234-123456789abc";
  for(let count=0;count<=paths.length;count++){
    await materialize(root,original.entries,original.blobs);
    await materialize(root,saved.entries.slice(0,count),saved.blobs,token);
    await replayMaterialization(root,checkpoint,target,saved.entries,saved.blobs,token);
    assert.deepEqual(await snapshot(root),target);
    await replayMaterialization(root,checkpoint,target,saved.entries,saved.blobs,token);
    assert.equal(await readFile(join(root,"independent.txt"),"utf8"),"verified independent work");
  }
  await materialize(root,original.entries,original.blobs);
  await writeFile(join(root,"text.txt"),"foreign user edit");
  await assert.rejects(replayMaterialization(root,checkpoint,target,saved.entries,saved.blobs,token),/Unexpected checkout edit/);
  assert.equal(await readFile(join(root,"text.txt"),"utf8"),"foreign user edit");
});

async function application(t, {scope=["text.txt","binary.bin"], paths=scope, manual=false}={}) {
  const root = await repository(t);
  const home = await mkdtemp(join(tmpdir(), "dl-application-"));
  t.after(() => rm(home, {recursive:true, force:true}));
  const directory = join(home, "deadlion", "refactoring", digest(root));
  if (manual) {
    const before = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = home;
    t.after(() => before === undefined ? delete process.env.XDG_STATE_HOME : process.env.XDG_STATE_HOME = before);
  }
  const base = await snapshot(root);
  const original = await captureEntries(root, base, paths);
  for (const path of paths) await writeFile(join(root,path),`candidate ${path}\n`);
  const candidate = await snapshot(root);
  const captured = await captureEntries(root, candidate, paths);
  await materialize(root, original.entries, original.blobs);
  const task = "11234567-1234-1234-1234-123456789abc";
  const bundle = join(directory, "candidates", "21234567-1234-1234-1234-123456789abc");
  const checkpoint = identity(base);
  const manifest = {schema:1, milestone:"T1", task, checkpoint, base, candidate, paths, entries:captured.entries};
  await saveBundle(bundle, manifest, captured.blobs);
  const manifestHash = identity(manifest);
  const blocker = {task:"31234567-1234-1234-1234-123456789abc", record:"deferrals/41234567-1234-1234-1234-123456789abc.json"};
  const retry = {task:blocker.task, deferred:blocker.record, reason:"fresh failure", receiptHash:digest("clean blocker"),
    candidate:{task, bundle, manifestHash, receiptHash:digest("candidate failure"), source:identity(candidate)}};
  const steps = {T1:{id:"T1", scope, depends:[]}};
  const current = {id:"campaign", root, status:"ACTIVE", revision:1, planHash:identity(steps), checkpoint,
    checkpointPath:"checkpoint.json", steps, candidates:{T1:[bundle]}, blockers:{T1:blocker},
    milestones:{T1:"DEFERRED"}, results:{}, selection:{kind:"campaign", session:"owner"}, execution:{analysisMs:10000}};
  await save(state(directory),current);
  await save(join(directory,current.checkpointPath),base);
  await save(join(directory,"global.json"),{baselineTask:join(home,"baseline")});
  await save(join(home,"baseline","task.json"),{root,policy:{}});
  return {root, directory, base, candidate, current, selected:{id:"T1", task, bundle, manifestHash, retry}};
}

const applyAutonomous = f => withCampaignLock(f.directory, () =>
  candidates.applyAutonomousCandidate(f.current,f.directory,f.selected));
const resumeAutonomous = f => withCampaignLock(f.directory, async () =>
  candidates.resumeAutonomousCandidate(await read(state(f.directory)),f.directory));

async function interruptApplication(f) {
  const rename = fs.rename;
  fs.rename = async (from,to) => {
    if (to === join(f.root,"binary.bin")) throw new Error("simulated power loss after first rename");
    return rename(from,to);
  };
  syncBuiltinESMExports();
  try { await assert.rejects(applyAutonomous(f),/simulated power loss/); }
  finally {
    fs.rename = rename;
    syncBuiltinESMExports();
  }
}

test("autonomous candidate journal resumes forward once with both task identities", async t => {
  const f = await application(t);
  await interruptApplication(f);
  const pending = await read(state(f.directory));
  assert.equal(pending.milestones.T1,"DEFERRED");
  assert.equal(pending.retryHistory,undefined);
  assert.equal(pending.reapplied.T1.status,"PENDING");
  assert.equal(pending.reapplied.T1.origin,"autonomous");
  assert.equal(await readFile(join(f.root,"text.txt"),"utf8"),"candidate text.txt\n");
  assert.equal(identity(await snapshot(f.root))===identity(f.candidate),false);
  const inode = (await stat(join(f.root,"text.txt"))).ino;
  assert.deepEqual(await resumeAutonomous(f),{kind:"ready",milestone:"T1"});
  assert.equal((await stat(join(f.root,"text.txt"))).ino,inode,"already reached rows are not rewritten");
  assert.deepEqual(await snapshot(f.root),f.candidate);
  const finished = await read(state(f.directory));
  assert.equal(finished.checkpoint,identity(f.base),"candidate was not accepted");
  assert.equal(finished.reapplied.T1.source,identity(f.candidate));
  assert.equal(finished.milestones.T1,"READY");
  assert.deepEqual(finished.results,{});
  assert.deepEqual(finished.retryHistory.T1,[{...f.selected.retry,checkpoint:finished.checkpoint}]);
  assert.ok(finished.execution.analysisMs < pending.execution.analysisMs + 1);
  assert.equal(await resumeAutonomous(f),undefined);
  assert.deepEqual(await read(state(f.directory)),finished);
});

test("a corrupt or conflicting recovery does not write other candidate rows", async t => {
  const f = await application(t);
  await interruptApplication(f);
  const pending = await read(state(f.directory));
  const binary = join(f.root,"binary.bin");
  await writeFile(join(f.root,"text.txt"),"foreign edit");
  await assert.rejects(resumeAutonomous(f),/Unexpected checkout edit/);
  assert.equal(await readFile(join(f.root,"text.txt"),"utf8"),"foreign edit");
  assert.deepEqual(await readFile(binary),Buffer.from([0,1,0,2]));
  assert.deepEqual(await read(state(f.directory)),pending);
  await writeFile(join(f.root,"text.txt"),"candidate text.txt\n");
  const manifestPath = join(f.selected.bundle,"manifest.json");
  await save(manifestPath,{...(await read(manifestPath)),otherTask:"not the authenticated manifest"});
  await assert.rejects(resumeAutonomous(f),/manifest|identity/i);
  assert.deepEqual(await readFile(binary),Buffer.from([0,1,0,2]));
  assert.deepEqual(await read(state(f.directory)),pending);
});

test("autonomous apply refuses out-of-scope bundles, obsolete checkpoints and ignored occupants", async t => {
  const outside = await application(t,{scope:["text.txt"],paths:["text.txt","binary.bin"]});
  await assert.rejects(applyAutonomous(outside),/scope/);
  assert.deepEqual(await snapshot(outside.root),outside.base);
  const stale = await application(t);
  await writeFile(join(stale.root,"gone.txt"),"unverified outside edit");
  await assert.rejects(applyAutonomous(stale),/checkpoint/i);
  assert.equal(await readFile(join(stale.root,"gone.txt"),"utf8"),"unverified outside edit");
  const ignored = await application(t,{paths:["text.txt","new.txt"],scope:["text.txt","new.txt"]});
  await writeFile(join(ignored.root,".git","info","exclude"),"new.txt\n");
  await writeFile(join(ignored.root,"new.txt"),"private ignored occupant");
  assert.deepEqual(await snapshot(ignored.root),ignored.base);
  await assert.rejects(applyAutonomous(ignored),/Unexpected checkout edit/);
  assert.equal(await readFile(join(ignored.root,"new.txt"),"utf8"),"private ignored occupant");
  assert.equal(await readFile(join(ignored.root,"text.txt"),"utf8"),"original\n");
});

test("manual application remains explicit and never records an autonomous retry", async t => {
  const f = await application(t,{manual:true});
  const ctx = {cwd:f.root};
  assert.equal(JSON.parse(await reintegrateCandidates(ctx,"T1")).applied,false);
  assert.deepEqual(await snapshot(f.root),f.base);
  assert.match(await applyCandidate(ctx,"T1"),/applied but not verified/);
  assert.deepEqual(await snapshot(f.root),f.candidate);
  assert.equal(await resumeAutonomous(f),undefined);
  const applied = await read(state(f.directory));
  assert.equal(applied.milestones.T1,"DEFERRED");
  assert.equal(applied.retryHistory,undefined);
  assert.equal(applied.reapplied.T1.status,"APPLIED");
  assert.match(await retryCandidate(ctx,"T1"),/queued for a fresh attempt/);
  assert.equal((await read(state(f.directory))).milestones.T1,"READY");
});

test('a released campaign restores unverified paths from its checkpoint and keeps the plan edit', async t => {
  const root = await mkdtemp(join(tmpdir(), "dl-restore-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", root]);
  await fs.mkdir(join(root, "scripts"), { recursive: true });
  await writeFile(join(root, "scripts/gate.sh"), "#!/bin/sh\nexit 0\n");
  await writeFile(join(root, "src.txt"), "original\n");
  await writeFile(join(root, "plan.md"), "Status: active\n");
  execFileSync("git", ["-C", root, "add", "."]);
  execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@x", "commit", "-qm", "base"]);
  const original = await snapshot(root), directory = await mkdtemp(join(tmpdir(), "dl-restore-state-"));
  await writeFile(join(root, "scripts/gate.sh"), "#!/bin/sh\nexit 1\n");
  await unlink(join(root, "src.txt"));
  await writeFile(join(root, "extra.py"), "unexpected\n");
  await writeFile(join(root, "plan.md"), "Status: active\n\n### T1: edited\n");
  const note = await restoreCheckpointPaths(directory, root, { path: "plan.md", checkpoint: digest(JSON.stringify(original)) },
    original, await snapshot(root));
  assert.match(note, /plan differs/);
  assert.equal(await readFile(join(root, "scripts/gate.sh"), "utf8"), "#!/bin/sh\nexit 0\n");
  assert.equal(await readFile(join(root, "src.txt"), "utf8"), "original\n");
  await assert.rejects(stat(join(root, "extra.py")), { code: "ENOENT" });
  assert.equal(await readFile(join(root, "plan.md"), "utf8"), "Status: active\n\n### T1: edited\n");
  assert.deepEqual(changes(original, await snapshot(root)), ["plan.md"]);
  assert.equal((await fs.readdir(join(directory, "recovery"))).length, 1);
});

test('restore refuses when the checkpoint bytes are not recoverable', async t => {
  const root = await mkdtemp(join(tmpdir(), "dl-restore-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", root]);
  await writeFile(join(root, "new.txt"), "one\n");
  const original = await snapshot(root);
  await writeFile(join(root, "new.txt"), "two\n");
  await assert.rejects(restoreCheckpointPaths(await mkdtemp(join(tmpdir(), "dl-restore-state-")), root,
    { path: "plan.md", checkpoint: digest(JSON.stringify(original)) }, original, await snapshot(root)),
  /bytes are unavailable/);
  assert.equal(await readFile(join(root, "new.txt"), "utf8"), "two\n");
});
