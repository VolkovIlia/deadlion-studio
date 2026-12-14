// Load the native OMP API lazily. Capability and evidence checks, not version
// comparisons, determine whether a semantic operation can be certified.
import { lspObservation } from "./diagnostics.mjs";
import { relative, resolve } from "node:path";
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { nativeRustDiagnostics } from "./rust-diagnostics.mjs";
import { nativePyrightLaunch } from "./pyright-launch.mjs";
import { nativeLspAttempt, withLspDeadline } from "./lsp-deadline.mjs";

export const diagnosticRequest = event =>
  event.toolName === "lsp" && event.input?.action === "diagnostics" && typeof event.input.file === "string";

export function mergeDiagnostic(previous, report) {
  const servers = report.server?.split(/,\s*/) ?? [];
  const prior = previous?.requiredServers ?? (previous?.status === "FAIL" ? previous.server?.split(/,\s*/) ?? [] : []);
  const required = previous?.required || previous?.status === "FAIL";
  if (report.status === "FAIL") return { ...report, required: true, requiredServers: [...new Set([...prior, ...servers])] };
  if (!report.sourceHash || required && (!servers.length ||
      !["PASS", "WARNING"].includes(report.status) || !prior.every(server => servers.includes(server))))
    return previous;
  return { ...report, required, requiredServers: prior };
}

// Diagnostics describe file bytes, not incidental tree state. The file identity
// is cheap enough to bind at call and result time even on a slow host, while the
// tree hash remains the strong binding when the full snapshot fits its budget.
export async function fileIdentity(root, file, signal) {
  const full = resolve(root, file);
  const info = await lstat(full).catch(() => undefined);
  if (!info?.isFile()) return undefined;
  signal?.throwIfAborted();
  return [info.mode & 0o7777, createHash("sha256").update(await readFile(full, { signal })).digest("hex")];
}

export async function observedDiagnostic(task, event, pending, snapshot, identity) {
  const report = lspObservation(event, task.tools?.omp);
  if (!report) return;
  const owned = pending?.task === task.id && pending.file === report.file;
  const source = owned && pending.source;
  const fileHash = owned && pending.fileHash && await identity(report.file);
  return { ...report, sourceHash: source && source === await snapshot() ? source : undefined,
    fileHash: fileHash && JSON.stringify(fileHash) === JSON.stringify(pending.fileHash) ? fileHash : undefined };
}

export function saveDiagnostic(task, cwd, report) {
  const file = relative(task.root, resolve(cwd, report.file));
  const previous = task.semantic?.[file];
  const current = mergeDiagnostic(previous, report);
  if (current === previous) return false;
  (task.semantic ??= {})[file] = current;
  return true;
}

async function sessionTool(cwd) {
  const { LspTool } = await import("@oh-my-pi/pi-coding-agent/lsp");
  const { findScopedSettings } = await import("@oh-my-pi/pi-coding-agent/config/settings");
  const settings = findScopedSettings(cwd);
  if (!settings) throw new Error("OMP session settings unavailable");
  return new LspTool({ cwd, settings, lspReadOnly: true });
}

export async function permitsInspection(cwd, input) {
  return withLspDeadline(undefined, 1000, async signal => {
    const tool = await sessionTool(cwd);
    signal.throwIfAborted();
    return tool.approval(input) === "read";
  });
}

async function query(cwd, input, signal) {
  return (await sessionTool(cwd)).execute("deadlion-" + input.action, input, signal);
}

// A cold or busy native server can fail its first hover. Retry only within
// the shared analysis deadline; a missing result is not semantic evidence.
export async function hover(cwd, file, target, signal, request = query) {
  const input = { action: "hover", file, ...target, timeout: 3 };
  let failure;
  for (let attempt = 0; attempt < 2; attempt++) {
    signal?.throwIfAborted();
    try {
      const result = await nativeLspAttempt(cwd, signal, 3000, attemptSignal => request(cwd, input, attemptSignal));
      signal?.throwIfAborted();
      const text = (result.content ?? []).filter(c => c.type === "text").map(c => c.text).join("\n");
      if (result.details?.success && result.details.serverName && text.trim())
        return { source: result.details.serverName, target, text };
      failure = new Error("Native LSP hover returned no usable evidence" + (text ? ": " + text.slice(0, 400) : ""));
    } catch (error) {
      signal?.throwIfAborted();
      failure = error;
    }
  }
  signal?.throwIfAborted();
  throw failure;
}

// Cold-start and busy native servers may cancel the first diagnostic pull.
// Retry only an unavailable/incomplete observation; never replace a concrete
// diagnostic error with a later clean summary. Both attempts share the
// caller's deadline and cancellation. The gate still binds the result to
// the exact checkout snapshot independently.
export async function diagnosticSummary(cwd, file, signal, runtime, request = query, attemptMs = [4000, 6500]) {
  let last;
  for (const ms of attemptMs) {
    signal?.throwIfAborted();
    const input = { action: "diagnostics", file, timeout: Math.max(1, Math.floor(ms / 1000)) };
    try {
      const result = await nativeLspAttempt(cwd, signal, ms, attemptSignal => request(cwd, input, attemptSignal));
      signal?.throwIfAborted();
      const report = lspObservation({ ...result, input, toolName: "lsp" }, runtime);
      if (report && ["FAIL", "PASS", "WARNING"].includes(report.status)) return report;
      last = report;
    } catch (error) {
      signal?.throwIfAborted();
      last = { source: "omp:lsp", file, status: "INCONCLUSIVE", reason: "Native LSP diagnostics: " + error.message };
    }
  }
  signal?.throwIfAborted();
  return last ?? {source:"omp:lsp", file, status:"INCONCLUSIVE", reason:"No complete diagnostic observation"};
}

export async function diagnostics(cwd, file, signal, runtime) {
  if (file.endsWith(".rs")) {
    const native = await nativeLspAttempt(cwd, signal, 11000, attemptSignal =>
      nativeRustDiagnostics(cwd, file, attemptSignal, runtime)).catch(error => {
        signal?.throwIfAborted();
        return {source:"omp:rust-analyzer-pull",file,server:"rust-analyzer",status:"INCONCLUSIVE",reason:error.message};
      });
    if (native.status !== "INCONCLUSIVE") return native;
    // Older or incompatible hosts may still expose a useful negative
    // diagnostic. A summary can never replace a complete positive Rust pull.
    if (!native.apiUnavailable || signal?.aborted) return native;
    try {
      const input = { action: "diagnostics", file, timeout: 4 };
      const result = await nativeLspAttempt(cwd, signal, 4000, attemptSignal => query(cwd, input, attemptSignal));
      const summary = lspObservation({ ...result, input, toolName: "lsp" }, runtime);
      return summary?.status === "FAIL" ? {...summary, nativeAttempt:native.reason} : native;
    } catch { return native; }
  }
  const report=await diagnosticSummary(cwd,file,signal,runtime);
  if(file.endsWith(".py") && report.status==="FAIL" && report.server?.split(/,\s*/).includes("pyright") &&
     report.output?.includes("(reportMissingImports)")){
    try { report.nativePyright=await nativePyrightLaunch(cwd,file,signal); }
    catch(error){if(signal?.aborted)throw error;report.qualificationIssue=error.message;}
  }
  return report;
}

// A previously observed mandatory Python diagnostic can be refreshed even
// without a blanket policy to start other project language servers.
export const requiredPythonProbe = diagnostics.bind(null);

export async function servers(cwd) {
  const { discoverStartupLspServers, getLspStatus } = await import("@oh-my-pi/pi-coding-agent/lsp");
  return { configured: discoverStartupLspServers(cwd, "available").map(s => s.name),
    clients: getLspStatus().map(({ name, status }) => ({ name, status })) };
}

export async function activeForFile(cwd, file) {
  const [{ getConfig, getServersForFile }, { getLspStatus }] = await Promise.all([
    import("@oh-my-pi/pi-coding-agent/lsp/config"), import("@oh-my-pi/pi-coding-agent/lsp"),
  ]);
  const clients = getLspStatus().filter(c => c.status === "ready");
  const matching = getServersForFile(getConfig(cwd), file);
  return matching.length > 0 && matching.every(([, config]) =>
    clients.some(client => client.name === config.command));
}
