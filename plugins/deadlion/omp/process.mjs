import { spawn } from "node:child_process";
import { basename } from "node:path";
import { withScratch } from "./scratch.mjs";

function collect(child, limit, overflow) {
  let bytes = 0;
  const buffers = { stdout: [], stderr: [] };
  for (const [stream, output] of Object.entries(buffers)) {
    child[stream].on("data", chunk => {
      bytes += chunk.length;
      if (bytes <= limit) output.push(chunk);
      else overflow();
    });
  }
  return () => Object.fromEntries(Object.entries(buffers).map(([stream, output]) =>
    [stream, Buffer.concat(output).toString()]));
}

function closePipes(child) {
  child.stdout.destroy();
  child.stderr.destroy();
  child.unref();
}

// Fedora process groups include the analyzer's compiler and worker children.
export function execute(argv, options) {
  if (options.scratch) return executeChild(argv, options);
  if (basename(argv[0]) === "dl-perf-gate")
    return withScratch(scratch => executeChild(argv, { ...options, scratch,
      env: { ...options.env ?? process.env, TMPDIR: scratch.directory } }));
  return executeChild(argv, options);
}

function executeChild(argv, { cwd, env = process.env, signal, timeout = 12000, maxBytes = 8 << 20, scratch }) {
  if (signal?.aborted) return Promise.reject(new Error("CANCELLED"));
  if (!(timeout > 0)) return Promise.reject(new Error("analysis budget exhausted"));
  return new Promise((resolve, reject) => {
    scratch?.beforeSpawn();
    const child = spawn(argv[0], argv.slice(1), {
      cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"],
    });
    try { scratch?.spawned(child.pid); }
    catch (error) {
      if (child.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch {} }
      child.on("error", () => {});
      child.stdout.destroy(); child.stderr.destroy();
      reject(error); return;
    }
    let reason;
    let grace;
    let fallback;
    const send = name => {
      if (!child.pid) return;
      try { process.kill(-child.pid, name); }
      catch (error) { if (error.code !== "ESRCH") finish(error); }
    };
    let finished = false;
    function finish(error, code) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(grace);
      clearTimeout(fallback);
      signal?.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve({ code, ...output() });
    }
    const stop = message => {
      if (reason || finished) return;
      reason = message;
      send("SIGTERM");
      if (finished) return;
      grace = setTimeout(() => send("SIGKILL"), 200);
      fallback = setTimeout(() => {
        closePipes(child);
        finish(new Error(reason));
      }, 500);
    };
    const abort = () => stop("CANCELLED");
    const deadline = Date.now() + timeout;
    let timer;
    const arm = () => { const remaining = deadline - Date.now();
      if (remaining <= 0) stop("analysis timeout");
      else timer = setTimeout(arm, Math.min(remaining, 2147483647)); };
    const output = collect(child, maxBytes, () => stop("analysis output limit exceeded"));
    if (Number.isFinite(timeout)) arm();
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    child.once("error", error => finish(error));
    child.once("close", (code, signum) => {
      if (reason) send("SIGKILL");
      finish(reason || signum ? new Error(reason ?? signum) : undefined, code);
    });
  });
}
