import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open as openFile, readFile, readlink, realpath, rename, symlink, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, posix } from "node:path";
import { contains } from "./coverage.mjs";
import { digest, snapshot } from "./evidence.mjs";

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const sha256 = data => createHash("sha256").update(data).digest("hex");

// A bundle is the only record of candidate bytes: snapshots keep modes and digests,
// never content, so a candidate must be captured before the checkout is restored.
export function classifyCandidatePaths(base, candidate, current, paths) {
  return paths.map(path => ({
    path,
    status: same(candidate.files[path], base.files[path]) ? "UNCHANGED" :
      same(current.files[path], candidate.files[path]) ? "ALREADY_PRESENT" :
      same(current.files[path], base.files[path]) ? "APPLICABLE" : "CONFLICT",
  }));
}

function checked(path) {
  const segments = typeof path === "string" ? path.split("/") : [];
  if (!path || path === "." || path === ".." || isAbsolute(path) || path.includes("\\") ||
      segments.includes(".git") || segments.includes("..") || posix.normalize(path) !== path)
    throw new Error("Unsafe candidate path: " + path);
  return path;
}

export async function captureEntries(root, tree, paths, maxBytes = 64 << 20) {
  const entries = [];
  const blobs = new Map();
  let total = 0;
  for (const raw of paths) {
    const path = checked(raw);
    const expected = tree.files[path]?.[1];
    if (expected == null) {
      entries.push({ path, kind: "deleted" });
      continue;
    }
    const full = join(root, path);
    if (await realpath(dirname(full)) !== dirname(full)) throw new Error("Symlink parent: " + path);
    if (expected[0] === "link") {
      const target = await readlink(full).catch(() => undefined);
      if (!target || target !== expected[1]) throw new Error("Candidate changed during capture: " + path);
      entries.push({ path, kind: "symlink", target });
      continue;
    }
    if (typeof expected[0] !== "number") throw new Error("Unsupported candidate file type: " + path);
    const handle = await openFile(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let bytes;
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.nlink !== 1 || before.mode !== expected[0] ||
          before.size > maxBytes - total)
        throw new Error("Candidate changed during capture: " + path);
      bytes = await handle.readFile();
      const after = await handle.stat();
      if (before.size !== after.size || before.mode !== after.mode || before.ctimeMs !== after.ctimeMs)
        throw new Error("Candidate changed during capture: " + path);
    } finally {
      await handle.close();
    }
    const observed = sha256(bytes);
    if (observed !== expected[1]) throw new Error("Candidate changed during capture: " + path);
    total += bytes.length;
    blobs.set(observed, bytes);
    entries.push({ path, kind: "file", mode: expected[0], sha256: observed });
  }
  return { entries, blobs };
}

async function durableFile(path, bytes, mode = 0o600) {
  const file = await openFile(path, "wx", mode);
  try { await file.writeFile(bytes); await file.chmod(mode); await file.sync(); }
  finally { await file.close(); }
}
export async function syncDirectory(path) {
  const dir = await openFile(path, "r");
  try { await dir.sync(); } finally { await dir.close(); }
}

export async function saveBundle(bundleDir, manifest, blobs) {
  const directory = join(bundleDir, "blobs");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const [hash, bytes] of blobs) {
    if (sha256(bytes) !== hash) throw new Error("Invalid candidate blob identity");
    await durableFile(join(directory, hash), bytes);
  }
  await syncDirectory(directory);
  await durableFile(join(bundleDir, "manifest.json"), JSON.stringify(manifest));
  await syncDirectory(bundleDir);
  await syncDirectory(dirname(bundleDir));
}

export async function readBundle(bundleDir) {
  const manifest = JSON.parse(await readFile(join(bundleDir, "manifest.json"), "utf8"));
  if (manifest.schema !== 1 || !Array.isArray(manifest.entries))
    throw new Error("Candidate bundle is incomplete: " + bundleDir);
  const blobs = new Map(), seen = new Set();
  for (const entry of manifest.entries) {
    checked(entry.path);
    if (seen.has(entry.path)) throw new Error("Duplicate candidate path: " + entry.path);
    seen.add(entry.path);
    const tree = manifest.candidate ?? manifest.tree;
    if (tree) {
      const expected = tree.files[entry.path]?.[1] ?? null;
      const actual = entry.kind === "deleted" ? null : entry.kind === "symlink" ? ["link", entry.target] : [entry.mode, entry.sha256];
      if (!same(expected, actual)) throw new Error("Candidate metadata differs from snapshot: " + entry.path);
    }
    if (entry.kind === "symlink") {
      if (typeof entry.target !== "string" || !entry.target)
        throw new Error("Candidate bundle is corrupt: " + entry.path);
    } else if (entry.kind === "file") {
      if (!/^[0-9a-f]{64}$/.test(entry.sha256) || !Number.isSafeInteger(entry.mode) ||
          (entry.mode & 0o170000) !== 0o100000 || (entry.mode & 0o7000))
        throw new Error("Candidate bundle is corrupt: " + entry.path);
      const blob = join(bundleDir, "blobs", entry.sha256);
      if (await realpath(blob).catch(() => null) !== blob) throw new Error("Unsafe candidate blob");
      const bytes = await readFile(blob).catch(() => {
        throw new Error("Candidate bundle is corrupt: " + entry.path);
      });
      if (sha256(bytes) !== entry.sha256) throw new Error("Candidate bundle is corrupt: " + entry.path);
      blobs.set(entry.sha256, bytes);
    } else if (entry.kind !== "deleted") {
      throw new Error("Candidate bundle is corrupt: " + entry.path);
    }
  }
  if (manifest.paths && (manifest.paths.length !== seen.size || manifest.paths.some(path => !seen.has(path))))
    throw new Error("Candidate bundle paths are incomplete");
  return { manifest, blobs };
}

// Preflight every entry before the first write. Atomic replacement never
// follows an existing final-component symlink or truncates a hard link.
async function safeParent(root, parent) {
  if (parent !== root && !parent.startsWith(root + "/")) throw new Error("Unsafe candidate parent");
  if (parent === root) {
    if (await realpath(root) !== root) throw new Error("Unsafe candidate root");
    return;
  }
  await safeParent(root, dirname(parent));
  const info = await lstat(parent).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (info && (!info.isDirectory() || info.isSymbolicLink())) throw new Error("Symlink parent: " + parent);
}

// Journal-owned temporaries have deterministic names, so an interrupted
// replacement can be safely resumed in an explicitly isolated checkout.
function restoreTemp(root, entry, token) {
  if (!/^[a-f0-9-]{36}$/.test(token)) throw new Error("Invalid restoration identity");
  return join(dirname(join(root, checked(entry.path))),
    ".deadlion-restore-" + token + "-" + digest(entry.path).slice(0, 16));
}

export async function saveDurable(path, data) {
  const temp = path + "." + randomUUID();
  await mkdir(dirname(path), {recursive:true, mode:0o700});
  try {
    await durableFile(temp, JSON.stringify(data));
    await rename(temp, path);
    await syncDirectory(dirname(path));
  } finally { await unlink(temp).catch(error => { if (error.code !== "ENOENT") throw error; }); }
}

export async function checkRestoreTemps(root, entries, token, recovering = false) {
  for (const entry of entries) {
    if (entry.kind === "deleted") continue;
    const temp = restoreTemp(root, entry, token);
    await safeParent(root, dirname(temp));
    const info = await lstat(temp).catch(error => { if (error.code !== "ENOENT") throw error; });
    if (!info) continue;
    if (!recovering || !(info.isFile() || info.isSymbolicLink()))
      throw new Error("Unexpected restoration temporary: " + temp);
    // This exact name was reserved before the durable journal was committed.
    await unlink(temp);
    await syncDirectory(dirname(temp));
  }
}

// A crashed restoration may contain only original or target bytes. Any other
// content, index change, or revision change must remain untouched.
export function assertRestoreProgress(before, target, observed, paths) {
  if (before.root !== target.root || before.root !== observed.root ||
      before.git !== target.git || before.git !== observed.git ||
      before.base !== target.base || before.base !== observed.base)
    throw new Error("Restoration checkout identity changed");
  const scope = new Set(paths);
  for (const path of new Set([...Object.keys(before.files), ...Object.keys(target.files), ...Object.keys(observed.files)])) {
    const original = before.files[path], expected = target.files[path], actual = observed.files[path];
    if (!scope.has(path) && !same(original, expected))
      throw new Error("Restoration target outside journal: " + path);
    if (!same(original?.[0], expected?.[0]))
      throw new Error("Restoration index differs: " + path);
    if (!same(actual, original) && (!scope.has(path) || !same(actual, expected)))
      throw new Error("Unexpected checkout edit during restoration: " + path);
  }
}

// Replay an already authorized transition, not a new edit. All bytes must
// match either the source or destination of this precise journal.
export async function replayMaterialization(root, before, target, entries, blobs, token) {
  const paths = entries.map(entry => entry.path);
  const observed = await snapshot(root);
  const temporary = new Set(entries.filter(entry=>entry.kind!=="deleted").map(entry =>
    posix.relative(root,restoreTemp(root,entry,token))));
  if ([...temporary].some(path=>observed.files[path]?.[0] != null))
    throw new Error("Restoration temporary has staged/index changes");
  const withoutTemps = {...observed,files:Object.fromEntries(Object.entries(observed.files)
    .filter(([path])=>!temporary.has(path)))};
  assertRestoreProgress(before,target,withoutTemps,paths);
  await checkRestoreTemps(root,entries,token,true);
  assertRestoreProgress(before,target,await snapshot(root),paths);
  // A path the snapshot cannot see is an ignored or private occupant, not a row
  // of this journal. Refuse before replacing unverified bytes.
  for (const entry of entries) {
    if (entry.kind === "deleted" || withoutTemps.files[entry.path]) continue;
    const present = await lstat(join(root,entry.path)).then(() => true, error => {
      if (error.code === "ENOENT") return false;
      throw error;
    });
    if (present) throw new Error("Unexpected checkout edit: " + entry.path);
  }
  await materialize(root,entries,blobs,token);
  const after = await snapshot(root);
  if (digest(JSON.stringify(after)) !== digest(JSON.stringify(target)))
    throw new Error("Journal transition incomplete; retained recovery evidence");
  return after;
}

// Construct a candidate target without replacing independent milestone files.
// The index cannot be changed by a worktree-only replay.
export function applicationTarget(before, candidate, paths) {
  const files = {...before.files};
  for (const path of paths) {
    checked(path);
    if (!same(before.files[path]?.[0],candidate.files[path]?.[0]))
      throw new Error("Candidate index differs: "+path);
    if (candidate.files[path] === undefined) delete files[path];
    else files[path] = candidate.files[path];
  }
  return {...before,files:Object.fromEntries(Object.entries(files).sort(([a],[b])=>a<b?-1:a>b?1:0))};
}

export async function materialize(root, entries, blobs, transaction) {
  for (const entry of entries) {
    const full = join(root, checked(entry.path));
    await safeParent(root, dirname(full));
    const existing = await lstat(full).catch(error => { if (error.code !== "ENOENT") throw error; });
    if (existing && !(existing.isFile() || existing.isSymbolicLink()))
      throw new Error("Unsupported existing file: " + entry.path);
    if (entry.kind === "file" && (!blobs.has(entry.sha256) || sha256(blobs.get(entry.sha256)) !== entry.sha256 ||
        !Number.isSafeInteger(entry.mode) || (entry.mode & 0o7000)))
      throw new Error("Candidate bundle is corrupt: " + entry.path);
    if (!["file", "symlink", "deleted"].includes(entry.kind)) throw new Error("Invalid candidate kind");
  }
  for (const entry of entries) {
    const full = join(root, checked(entry.path));
    const parent = dirname(full);
    await safeParent(root, parent);
    if (entry.kind === "deleted") {
      const removed = await unlink(full).then(() => true, error => {
        if (error.code !== "ENOENT") throw error;
        return false;
      });
      if (removed) await syncDirectory(parent);
      continue;
    }
    // A resumed journal may reach rows it already restored. Rewriting identical
    // bytes would change the inode and lose that proven progress.
    const current = await lstat(full).catch(error => { if (error.code !== "ENOENT") throw error; });
    if (entry.kind === "symlink" && current?.isSymbolicLink() && await readlink(full) === entry.target) continue;
    if (entry.kind === "file" && current?.isFile() && (current.mode & 0o7777) === (entry.mode & 0o7777) &&
        sha256(await readFile(full)) === entry.sha256) continue;
    await mkdir(parent, { recursive: true });
    if (await realpath(parent) !== parent) throw new Error("Symlink parent: " + entry.path);
    const temporary = transaction ? restoreTemp(root, entry, transaction) :
      join(parent, ".deadlion-restore-" + randomUUID());
    try {
      if (entry.kind === "symlink") await symlink(entry.target, temporary);
      else await durableFile(temporary, blobs.get(entry.sha256), entry.mode & 0o777);
      await rename(temporary, full);
      await syncDirectory(parent);
    } finally { await unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error; }); }
  }
}

// Checkpoint bytes are captured while the verified tree is intact, so a later
// dirty deferral can restore that exact state instead of the Git index.
export async function saveCheckpointBytes(taskDirectory, root, tree, scope) {
  const paths = Object.keys(tree.files).filter(path => scope.some(entry => contains(entry, path)));
  const { entries, blobs } = await captureEntries(root, tree, paths);
  await saveBundle(join(taskDirectory, "checkpoint-bytes"),
    { schema: 1, checkpoint: digest(JSON.stringify(tree)), tree, scope, paths, entries }, blobs);
}

export async function loadCheckpointBytes(taskDirectory, checkpoint) {
  const bundle = await readBundle(join(taskDirectory, "checkpoint-bytes")).catch(() => {
    throw new Error("Checkpoint bytes unavailable; manual recovery only.");
  });
  if (bundle.manifest.checkpoint !== checkpoint || !bundle.manifest.tree ||
      digest(JSON.stringify(bundle.manifest.tree)) !== checkpoint)
    throw new Error("Checkpoint bytes unavailable; manual recovery only.");
  return { tree: bundle.manifest.tree, entries: bundle.manifest.entries, blobs: bundle.blobs };
}
