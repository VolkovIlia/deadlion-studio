import { basename, dirname, relative, resolve } from "node:path";
import { realpath } from "node:fs/promises";
import { contains, scopeList } from "./coverage.mjs";
import { digest, read, toolIdentity } from "./evidence.mjs";
import { execute } from "./process.mjs";

const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const gateName = /^gate-[a-f0-9-]{36}\.json$/;

// A complete approved dependency declaration plus explicit exact exclusions
// is necessary for reuse across changed bytes. Otherwise bind the whole tree.
export function reviewedExclusions(contract, candidateRoot, contractPath) {
  const spec = contract.benchmark;
  if (!spec || spec.dependency_scope_complete !== true ||
      !scopeList(spec.dependency_paths) || !scopeList(spec.candidate_files)) return [];
  const exclusions = spec.reviewed_non_dependency_paths ?? [];
  if (!scopeList(exclusions) || exclusions.includes(".")) return [];
  if (!scopeList([candidateRoot])) return [];
  const candidate = path => candidateRoot === "." ? path : candidateRoot + "/" + path;
  const scaling = contract.scaling?.implementations?.[contract.choice]?.files ?? [];
  if (scaling.length && !scopeList(scaling)) return [];
  const closure = [...spec.dependency_paths, ...spec.candidate_files.map(candidate),
    ...scaling.map(candidate)];
  if (contractPath && scopeList([contractPath])) closure.push(dirname(contractPath));
  return exclusions.filter(path => !closure.some(dep => contains(dep,path) || contains(path,dep)));
}

// The RPC reply path and resume switch belong to the controller, not the
// workload. Run the evaluator with the same environment we bind to its receipt.
export function contractEnvironment(task, name, source = process.env) {
  const env = { ...source };
  delete env.DL_VERDICT_FILE;
  delete env.DL_OPERATION_RESULT_FILE;
  delete env.DL_RESUME_TASK;
  if (name === "approved contracts") {
    env.DL_PERF_BASE = task.base;
    env.DL_PERF_PROJECT_SCOPE = task.baselineCapture || task.refactorFinal ? "1" : "conservative";
  }
  return env;
}

export function scopedContractIdentity(task, current, tools, name, argv, env, exclusions) {
  const ignored = new Set(exclusions);
  const files = Object.fromEntries(Object.entries(current.files).filter(([path])=>!ignored.has(path)));
  return digest(JSON.stringify({version:1, task:task.id, baseline:task.baselineHash,
    base:task.base, approval:task.approvalHash, policy:task.policy,
    producer:toolIdentity(tools), name, argv,
    environment:digest(JSON.stringify(Object.entries(env).sort(([a],[b])=>a.localeCompare(b)))),
    exclusions:[...ignored].sort(), checkout:{...current,files}}));
}

async function projectExclusions(task, options) {
  const git = (...args) => execute(["git",...args],{...options,cwd:task.root,maxBytes:8<<20});
  const names = await git("ls-tree","-rz","--name-only",task.base,"--",".performance");
  if (names.code) return [];
  const paths = names.stdout.split("\0").filter(path=>/^\.performance\/.+\/contract\.json$/.test(path));
  if (!paths.length) return undefined;
  let common;
  for (const path of paths) {
    const value = await git("show",task.base+":"+path);
    if (value.code) return [];
    const contract = JSON.parse(value.stdout);
    const root = contract.benchmark?.candidate_root ?? dirname(path);
    const excluded = reviewedExclusions(contract,root,path);
    common = common === undefined ? excluded : common.filter(p=>excluded.includes(p));
    if (!common.length) return [];
  }
  return common ?? [];
}

export async function contractIdentity(task, current, tools, name, argv, env, options = {}) {
  // Final cumulative and baseline measurements are intentionally fresh.
  if (!current || !tools || task.baselineCapture || task.refactorFinal) return;
  let exclusions = [];
  if (name === "performance contract") {
    const contract = await read(task.approved);
    const root = relative(task.root,task.candidate) || ".";
    const source = task.contract && relative(task.root,task.contract);
    exclusions = reviewedExclusions(contract,root,source);
  } else if (name === "approved contracts") exclusions = await projectExclusions(task,options);
  else return;
  if (exclusions === undefined) return;
  return scopedContractIdentity(task,current,tools,name,argv,env,exclusions);
}

export async function loadContractEvidence(task, reference, identity, name) {
  if (!reference || reference.identity !== identity || reference.name !== name) return;
  try {
    const path = resolve(reference.receipt);
    if (dirname(path) !== resolve(task.directory) || !gateName.test(basename(path)) ||
        await realpath(path) !== path) return;
    const donor = await read(path);
    if (digest(JSON.stringify(donor)) !== reference.receiptHash ||
        donor.task !== task.id || donor.baselineHash !== task.baselineHash ||
        donor.stableInputs !== true || !same(donor.policy,task.policy)) return;
    const check = donor.checks.find(c=>c.name === name && c.contractIdentity === identity);
    if (check?.status !== "PASS" || check.data?.status !== "VERIFIED" || check.reusedEvidence) return;
    return {...check,reusedEvidence:{receipt:path,receiptHash:reference.receiptHash,identity,name}};
  } catch { return; }
}

export async function revalidateContractReuse(task,evidence,current,tools,options) {
  for (const check of evidence.checks ?? []) {
    if (!check.reusedEvidence) continue;
    const env = contractEnvironment(task, check.name);
    const identity = await contractIdentity(task,current,tools,check.name,check.contractArgv,env,options);
    const observed = await loadContractEvidence(task,check.reusedEvidence,identity,check.name);
    if (!observed || !same(observed,check)) throw new Error("Reused performance evidence is stale");
  }
}

export async function rememberContractEvidence(task,evidence,receipt,receiptHash) {
  // Only independently completed measurements from a stable failed full gate.
  // Never reuse a cancelled, partial, cumulative or merely asserted sample.
  if (!evidence.stableInputs || evidence.status === "PASS" || task.baselineCapture || task.refactorFinal) return;
  const check = evidence.checks.find(c=>c.contractIdentity && c.status === "PASS" &&
    c.data?.status === "VERIFIED" && !c.reusedEvidence);
  if (!check) return;
  task.contractEvidence = {receipt,receiptHash,identity:check.contractIdentity,name:check.name};
}
