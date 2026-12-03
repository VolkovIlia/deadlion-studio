import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { contains } from "./coverage.mjs";
import { digest } from "./evidence.mjs";
import { state } from "./refactor-state.mjs";

const run = promisify(execFile);
const byteLimit = 64 << 20; // Same aggregate ceiling as checkpoint capture.
const sha256 = /^[a-f0-9]{64}$/;
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function remainingOptions(options) {
  const deadline = Date.now() + (options.timeout ?? 12000);
  return () => {
    if (options.signal?.aborted) throw new Error("CANCELLED");
    const timeout = deadline - Date.now();
    if (!(timeout > 0)) throw new Error("Structural input analysis budget exhausted");
    return { ...options, timeout };
  };
}

function originalRows(task, baseline, paths) {
  if (!baseline || baseline.root !== task.root || !isAbsolute(task.root) ||
      digest(JSON.stringify(baseline)) !== task.baselineHash)
    throw new Error("Original structural baseline identity changed");
  return paths.map(path => {
    if (typeof path !== "string" || /[\\\0]/.test(path) ||
        path.split("/").some(part => !part || part === "." || part === ".." || part === ".git"))
      throw new Error("Unsafe structural input path: " + path);
    const scope = task.refactor?.step?.scope;
    if (scope && !scope.some(entry => contains(entry, path))) throw new Error("Outside milestone scope: " + path);
    const entry = Object.hasOwn(baseline.files, path) && baseline.files[path]?.[1];
    if (!Array.isArray(entry) || !Number.isSafeInteger(entry[0]) ||
        (entry[0] & constants.S_IFMT) !== constants.S_IFREG || typeof entry[1] !== "string" || !sha256.test(entry[1]))
      throw new Error("No regular structural baseline file for path: " + path);
    return { path, sha256: entry[1] };
  });
}

async function safeDirectory(path) {
  if (!isAbsolute(path) || await realpath(path) !== path)
    throw new Error("Unsafe structural input directory: " + path);
}

async function readRegular(path, limit, remaining, consume) {
  remaining();
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const file = await open(path, flags).catch(error => {
    if (error.code === "ELOOP") throw new Error("Unsafe structural input symlink: " + path);
    throw error;
  });
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error("Unsafe structural input file: " + path);
    if (stat.size > limit) throw new Error("Structural input byte limit exceeded: " + path);
    let size = 0;
    for await (const chunk of file.createReadStream()) {
      remaining();
      size += chunk.length;
      if (size > limit) throw new Error("Structural input byte limit exceeded: " + path);
      consume(chunk);
    }
    return size;
  } finally { await file.close(); }
}

async function acceptedDirectories(task, remaining) {
  await safeDirectory(task.refactorFinal);
  const chunks = [];
  const size = await readRegular(state(task.refactorFinal), byteLimit, remaining, chunk => chunks.push(chunk));
  const current = JSON.parse(Buffer.concat(chunks, size));
  if (current.root !== task.root || current.id !== task.missionId || current.baseline !== task.baselineHash)
    throw new Error("Original structural baseline no longer matches the campaign");
  const directories = new Set();
  for (const { task: id, receipt } of Object.values(current.results)) {
    if (typeof id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error("Unsafe accepted milestone task ID");
    const directory = join(dirname(task.directory), id);
    if (dirname(receipt) !== directory) throw new Error("Unsafe accepted milestone task directory");
    directories.add(directory);
  }
  return directories;
}

async function checkpointBlobs(ctx, pending, directories, final) {
  for (const directory of directories) {
    if (!pending.size) break;
    const store = join(directory, "checkpoint-bytes", "blobs");
    ctx.remaining();
    try { await safeDirectory(store); }
    catch (error) { if (error.code !== "ENOENT") throw error; continue; }
    for (const [hash, row] of pending) {
      const blob = join(store, hash);
      const check = createHash("sha256");
      let size;
      try { size = await readRegular(blob, ctx.left, ctx.remaining, chunk => check.update(chunk)); }
      catch (error) { if (error.code !== "ENOENT") throw error; continue; }
      if (check.digest("hex") !== hash) throw new Error("Checkpoint digest mismatch: " + row.path);
      ctx.left -= size;
      ctx.blobs.set(hash, blob);
      pending.delete(hash);
    }
  }
  if (!final && pending.size) throw new Error("Checkpoint bytes unavailable: " + pending.values().next().value.path);
}

async function gitBytes(ctx, args, limit, path) {
  const { signal, timeout, env } = ctx.remaining();
  try {
    const result = await run("git", ["--no-replace-objects", "--literal-pathspecs", ...args], {
      cwd: ctx.root, encoding: "buffer", maxBuffer: limit, signal, killSignal: "SIGKILL",
      timeout: Math.min(timeout, 2147483647), env: { ...env ?? process.env, GIT_NO_LAZY_FETCH: "1" },
    });
    return result.stdout;
  } catch (error) {
    ctx.remaining();
    if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw new Error("Structural input byte limit exceeded: " + path);
    throw new Error("Original Git bytes unavailable: " + path, { cause: error });
  }
}

async function originalGitBlobs(ctx, base, rows) {
  const verified = new Map();
  if (!objectId.test(base)) throw new Error("Registered original Git revision unavailable: " + rows[0].path);
  // Literal path lookups in the registered tree; neither the worktree nor its index is consulted.
  for (let i = 0; i < rows.length; i += 128) {
    const batch = rows.slice(i, i + 128);
    const paths = batch.map(row => row.path);
    const tree = await gitBytes(ctx, ["ls-tree", "-z", base, "--", ...paths], 1 << 20, paths[0]);
    const ids = new Map();
    for (const entry of tree.toString("utf8").split("\0")) {
      const match = /^(?:100644|100755) blob ([0-9a-f]+)\t([\s\S]+)$/.exec(entry);
      if (match && objectId.test(match[1])) ids.set(match[2], match[1]);
    }
    for (const { path, sha256: hash } of batch) {
      if (!ids.has(path)) throw new Error("Original Git regular file unavailable: " + path);
      const id = ids.get(path);
      if (verified.has(id)) {
        if (verified.get(id) !== hash) throw new Error("Original Git digest mismatch: " + path);
        continue;
      }
      const bytes = await gitBytes(ctx, ["cat-file", "blob", id], ctx.left, path);
      if (digest(bytes) !== hash) throw new Error("Original Git digest mismatch: " + path);
      ctx.left -= bytes.length;
      const blob = join(ctx.temp, hash);
      await writeFile(blob, bytes, { flag: "wx", mode: 0o600 });
      ctx.blobs.set(hash, blob);
      verified.set(id, hash);
    }
  }
}

export async function withFrozenInputs(task, baseline, paths, options, action) {
  const remaining = remainingOptions(options);
  remaining();
  const rows = originalRows(task, baseline, paths);
  const directories = task.refactorFinal ? await acceptedDirectories(task, remaining) : [task.directory];
  const scratch = await realpath(tmpdir()), rel = relative(task.root,scratch);
  if (rel !== ".." && !rel.startsWith(".."+sep)) throw new Error("Structural scratch must be outside the working checkout");
  const temp = await mkdtemp(join(scratch, "dl-structural-"));
  try {
    const ctx = { remaining, root: task.root, temp, blobs: new Map(), left: Math.min(byteLimit, options.maxBytes ?? byteLimit) };
    const pending = new Map(rows.map(row => [row.sha256, row]));
    await checkpointBlobs(ctx, pending, directories, !!task.refactorFinal);
    if (pending.size) await originalGitBlobs(ctx, baseline.base, rows.filter(row => pending.has(row.sha256)));
    for (const row of rows) row.blob = ctx.blobs.get(row.sha256);
    const file = join(temp, "manifest.json");
    await writeFile(file, JSON.stringify(rows), { flag: "wx", mode: 0o600 });
    const result = await action(file, remaining());
    remaining();
    return result;
  } finally { await rm(temp, { recursive: true, force: true }); }
}
