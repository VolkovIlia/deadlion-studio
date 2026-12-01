import { homedir } from "node:os";
import { basename, join } from "node:path";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { writeFileSync, renameSync } from "node:fs";
import { randomUUID } from "node:crypto";

const uid = process.getuid();
const leasePath = directory => join(directory, "lease.json");
const boot = () => readFile("/proc/sys/kernel/random/boot_id", "utf8").then(s => s.trim());
function alive(pid, group = false) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return true;
  try { process.kill(group ? -pid : pid, 0); return true; }
  catch (error) { return error.code !== "ESRCH"; }
}
async function privateDir(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) || await realpath(path) !== path)
    throw new Error("Unsafe verifier scratch directory: " + path);
}
function store(directory, data) {
  const temp = join(directory, ".lease-" + randomUUID());
  writeFileSync(temp, JSON.stringify(data), { mode: 0o600, flag: "wx" });
  renameSync(temp, leasePath(directory));
}
async function reap(root, bootId) {
  for (const name of await readdir(root)) {
    if (!/^job-[A-Za-z0-9]{6}$/.test(name)) continue;
    const directory = join(root, name);
    try {
      const stat = await lstat(directory);
      if (!stat.isDirectory() || stat.uid !== uid || await realpath(directory) !== directory) continue;
      const manifest = await lstat(leasePath(directory));
      if (!manifest.isFile() || manifest.uid !== uid) continue;
      const lease = JSON.parse(await readFile(leasePath(directory), "utf8"));
      if (lease.schema !== 1 || lease.name !== name || lease.uid !== uid ||
          !Array.isArray(lease.groups)) continue;
      // A crash during spawn registration is ambiguous. Retain until reboot,
      // rather than deleting a directory that an unidentified worker may use.
      if (lease.boot === bootId && (lease.starting || alive(lease.parent) ||
          lease.groups.some(pid => alive(pid, true)))) continue;
      await rm(directory, { recursive: true, force: true });
    } catch { /* Never delete unknown or malformed scratch ownership. */ }
  }
}

export async function withScratch(action, root = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "deadlion", "scratch")) {
  await privateDir(root);
  const bootId = await boot();
  await reap(root, bootId);
  const directory = await mkdtemp(join(root, "job-"));
  const lease = { schema: 1, name: basename(directory), uid, boot: bootId,
    parent: process.pid, groups: [], starting: false };
  store(directory, lease);
  const scratch = { directory,
    beforeSpawn() { lease.starting = true; store(directory, lease); },
    spawned(pid) { if (pid) lease.groups.push(pid); lease.starting = false; store(directory, lease); },
  };
  try { return await action(scratch); }
  finally {
    if (!lease.starting && !lease.groups.some(pid => alive(pid, true)))
      await rm(directory, { recursive: true, force: true });
  }
}
