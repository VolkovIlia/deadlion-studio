import { fileURLToPath } from "node:url";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import { chargeAnalysis, exhausted, operationTimeout, timeLeft } from "./execution.mjs";
import { execute } from "./process.mjs";
import { withFrozenInputs } from "./structural-inputs.mjs";
import { ratchet } from "./ratchet.mjs";
import { digest } from "./evidence.mjs";

export { captureStructure, ensureStructuralBudget, structuralOptions };
const metricsHelper = fileURLToPath(new URL("structural.py", import.meta.url));
export function structuralMetrics(root, options = {}) {
  return measure(root, [], options);
}

async function shellParser(task) {
  const tool = task.tools?.tools?.["ast-grep"];
  if (!tool?.path || !isAbsolute(tool.path) || !Array.isArray(tool.identity)) return [];
  try {
    const executable = await realpath(tool.path);
    const rel = relative(await realpath(task.root), executable);
    if (!rel || rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel)) return [];
    const info = await stat(executable, {bigint:true});
    const identity = [info.dev, info.ino, info.size, info.ctimeNs].map(Number);
    if (info.isFile() && identity.every((value,index) => value === tool.identity[index]))
      return ["--bash-parser",executable];
  } catch { /* Continue with the syntax-only measurement. */ }
  return [];
}

async function measure(root, args, options) {
  const result = await execute(["python3", "-I", "-S", metricsHelper, "--discover-lizard", ...args],
    {maxBytes:32 << 20, ...options, cwd:root});
  if (result.code) throw new Error(result.stderr.trim().split("\n").at(-1) || "Structural analyzer failed");
  return JSON.parse(result.stdout);
}

async function restoreMeasurements(task, original, measured, paths, tree, remaining, parserArgs) {
  const lizard = paths.filter(path => original.files[path]?.issue === "Lizard unavailable" &&
    measured.lizard && original.files[path].language !== ".sh");
  const shell = paths.filter(path => {
    const row = original.files[path];
    return row?.issue === "Possible shell function declaration; function sizes unavailable" ||
      row?.issue === "Lizard unavailable" && row.language === ".sh";
  }).filter(path => parserArgs.length && measured.files[path] && !measured.files[path].issue);
  const missing = [...lizard, ...shell];
  if (!missing.length) return {before:original};
  const args = measured.lizardVersion ? [measured.lizardVersion] : [];
  const records = await withFrozenInputs(task, tree.baseline, missing, remaining(), manifest =>
    measure(task.root, [...parserArgs,"--frozen",manifest,...args], remaining()));
  // ratchet reads only touched file records. Keep full historical project totals and limits.
  const files = Object.fromEntries(paths.filter(p => Object.hasOwn(original.files,p)).map(p => [p,original.files[p]]));
  const evidence = Object.create(null), unresolved=[];
  for (const path of missing) {
    const row = records[path], old = files[path];
    if (!row || row.issue || !Array.isArray(row.functions) || row.fingerprint !== old.fingerprint ||
        row.lines !== old.lines || row.language !== old.language){
      unresolved.push({name:path,reason:"Cannot remeasure original " + path + ": " + (row?.issue || "baseline record differs"),status:"INCONCLUSIVE"});
      continue;
    }
    files[path] = row;
    evidence[path] = {sha256:tree.baseline.files[path][1][1],functions:row.functions.length};
  }
  return {before:{...original,files},unresolved,recoveredBaseline:{lizardVersion:measured.lizardVersion,files:evidence}};
}

function functionSummary(file) {
  if (!file || file.issue) return null;
  const functions = file.functions;
  if (!Array.isArray(functions)) return null;
  return {count:functions.length,maxLines:functions.reduce((n,fn)=>Math.max(n,fn.lines),0)};
}

export async function structuralCheck(original, task, paths, options, tree) {
  const end = Date.now() + (options.timeout ?? operationTimeout(task));
  const remaining = () => ({...options,timeout:end-Date.now()});
  // Project totals always cover all sources. Only changed paths enter the function ratchet.
  const scope = JSON.stringify(paths);
  const args = Buffer.byteLength(scope) <= 32768 ? ["--changed",scope] : [];
  const parserArgs = await shellParser(task);
  const measured = await measure(task.root,[...parserArgs,...args],remaining());
  let recovered = {before:original}, detail;
  try { recovered = await restoreMeasurements(task,original,measured,paths,tree,remaining,parserArgs); }
  catch (error) {
    if (options.signal?.aborted) throw error;
    detail = error.message;
  }
  const violations = ratchet(recovered.before,measured,paths,tree);
  if(recovered.unresolved?.length)violations.unshift(...recovered.unresolved);
  if (detail) violations.unshift({name:"checkpoint function measurements",reason:detail,status:"INCONCLUSIVE"});
  const ratchetDigest = digest(JSON.stringify({violations, sloc: measured.sloc}));
  // Only a project-total SLOC rise may be authorized; per-file, function and
  // dependency regressions keep their original verdict. INCONCLUSIVE rows (for
  // example shell functions without line data) do not deny the authorization.
  const failing = violations.filter(v => v.status === "FAIL");
  const authorized = authorizedSlocGrowth(task, violations, ratchetDigest);
  const status = authorized ? "INCONCLUSIVE" :
    violations.some(v=>v.status==="FAIL") ? "FAIL" : violations.length ? "INCONCLUSIVE" : "PASS";
  const functions = Object.fromEntries(paths.filter(p=>original.files[p] || measured.files[p])
    .map(p=>[p,{before:functionSummary(recovered.before.files[p]),after:functionSummary(measured.files[p])}]));
  return {name:"structural ratchet",status,
    reason: authorized ? "structural ratchet: SLOC growth authorized " + failing[0].baseline + " → " + measured.sloc +
      " (ratchet " + ratchetDigest + ")" :
      violations.slice(0,5).map(v=>v.name+" "+(v.reason ?? v.baseline+" → "+v.value)).join(", ") +
      (violations.length ? " (ratchet " + ratchetDigest + ")" : ""),
    data:{violations,sloc:measured.sloc,projects:measured.projects,functions,lizardVersion:measured.lizardVersion,
      ratchet:ratchetDigest,
      ...(authorized && {growthAuthorized: measured.sloc - failing[0].baseline}),
      unresolvedMeasurements:violations.filter(v=>v.status==='INCONCLUSIVE'),
      recoveredBaseline:recovered.recoveredBaseline,measuredFiles:paths.filter(p=>measured.files[p] && !measured.files[p].issue)}};
}

function ensureStructuralBudget(task, signal, now = Date.now()) {
  if (signal?.aborted) throw new Error("CANCELLED");
  const reason = exhausted(task, now);
  if (reason) throw new Error(reason);
}

export function authorizedSlocGrowth(task, violations, ratchetDigest) {
  const failing = violations.filter(v => v.status === "FAIL");
  return failing.length === 1 && failing[0].name === ". SLOC" &&
    task.ratchetAuthorization === ratchetDigest;
}

function structuralOptions(task, signal, now = Date.now()) {
  ensureStructuralBudget(task, signal, now);
  return { signal, timeout: Math.min(operationTimeout(task), timeLeft(task, now)) };
}

async function captureStructure(task, signal, scope) {
  const started = Date.now();
  const options = structuralOptions(task, signal, started);
  // Outside-scope edits fail the milestone gate. Project totals still cover the entire checkout.
  const paths = scope && JSON.stringify(scope);
  const args = paths && Buffer.byteLength(paths) <= 32768 ? ["--scope", paths] : [];
  try { return await measure(task.root, [...await shellParser(task),...args], options); }
  finally { chargeAnalysis(task, started); }
}
