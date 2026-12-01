import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applicationTarget, assertRestoreProgress, captureEntries, checkRestoreTemps, classifyCandidatePaths, materialize, readBundle, replayMaterialization, saveBundle }
  from "../plugins/deadlion/omp/candidate-bundle.mjs";
import { changedBlockerTools } from "../plugins/deadlion/omp/deferred-inputs.mjs";
import { digest, snapshot } from "../plugins/deadlion/omp/evidence.mjs";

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
