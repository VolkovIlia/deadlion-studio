import { homedir } from "node:os";
import { basename, join } from "node:path";
import { lstat, mkdir, readFile, realpath, rename, rm, open } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const uid = process.getuid();
const helper = fileURLToPath(new URL("./scratch-worker.py", import.meta.url));
const call = promisify(execFile);
const boot = () => readFile("/proc/sys/kernel/random/boot_id", "utf8").then(s => s.trim());

async function privateDir(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await lstat(path, {bigint:true});
  if (!stat.isDirectory() || stat.uid !== BigInt(uid) || (stat.mode & 0o077n) || await realpath(path) !== path)
    throw new Error("Unsafe verifier scratch directory: " + path);
  return [String(stat.dev), String(stat.ino)];
}

async function startIdentity() {
  const stat = await readFile("/proc/self/stat","utf8");
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
}

async function durableCreate(path, data) {
  const handle = await open(path, "wx", 0o600);
  try { await handle.writeFile(data); await handle.sync(); }
  finally { await handle.close(); }
}

export async function reapScratch(root, own = "") {
  await privateDir(root);
  await call("python3", ["-I", helper, "reap", root, String(process.pid), await startIdentity(), own],
    {timeout: 10000, maxBuffer: 1 << 20});
}

// Every evaluator starts through a supervisor which registers under a per-job
// flock before any work and kills its own process group if this owner dies.
// No spawn-registration window can leave an unidentified live evaluator.
export async function withScratch(action, root = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "deadlion", "scratch")) {
  const rootIdentity = await privateDir(root);
  await reapScratch(root);
  const token = randomUUID();
  const bootId = await boot(), start = await startIdentity();
  const directory = join(root,"job-"+token);
  // Allocate a named staging directory whose creator is identifiable even if
  // SIGKILL strikes before the lease exists. No evaluator can use this path.
  const staging = join(root, "init-"+process.pid+"-"+start+"-"+bootId+"-"+token);
  await mkdir(staging,{mode:0o700});
  let published = false;
  try {
    const lease = {schema:3, name:basename(directory), uid, boot:bootId,
      parent:{pid:process.pid,start}, root:rootIdentity,
      directory:await privateDir(staging), token};
    await durableCreate(join(staging,"worker.lock"), "");
    await durableCreate(join(staging,"lease.json"), JSON.stringify(lease));
    const fd = await open(staging,"r");
    try { await fd.sync(); } finally { await fd.close(); }
    await rename(staging,directory);
    published = true;
    const parent = await open(root,"r");
    try { await parent.sync(); } finally { await parent.close(); }
  } catch (error) {
    // No worker has been launched yet.
    try { await rm(published ? directory : staging,{recursive:true,force:true}); }
    catch(cleanup) { error.message+="; scratch allocation cleanup: "+cleanup.message; }
    throw error;
  }
  const scratch = {directory, wrap(argv) {
    return ["python3","-I",helper,"run",directory,token,...argv];
  }};
  let failure;
  try { return await action(scratch); }
  catch(error) { failure=error; throw error; }
  finally {
    try {
      // The guard can still be draining detached children after the host's
      // local tool timeout. Retry only this lease, not arbitrary directories.
      const deadline=Date.now()+6000;
      do {
        await reapScratch(root,basename(directory));
        if(!await lstat(directory).catch(error=>{if(error.code!=="ENOENT")throw error;})) break;
        if(Date.now()>=deadline)throw new Error("Owned verifier scratch cleanup pending: "+directory);
        await new Promise(resolve=>setTimeout(resolve,100));
      } while(true);
    } catch(error) {
      // Keep the original infrastructure/cancellation diagnosis.
      if(failure)failure.message+="; "+error.message;
      else throw error;
    }
  }
}
