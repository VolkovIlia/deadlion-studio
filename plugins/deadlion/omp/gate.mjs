import { invariantRisk } from "./invariant-risk.mjs";
import { join, basename, dirname, relative, resolve } from "node:path";
import { receiptFor } from "./gate-receipt.mjs";
import { realpath, stat } from "node:fs/promises";
import { activeForFile, mergeDiagnostic, requiredPythonProbe } from "./lsp.mjs";
import { qualifyPyrightChecks } from "./qualified-pyright.mjs";
import { boundRustReport } from "./rust-diagnostics.mjs";
import { boundedSweep, capEvidence } from "./complexity-review.mjs";
import { checkSemgrep } from "./semgrep.mjs";
import { execute } from "./process.mjs";
import { changes, digest, limits, persist, read, samePython, scripts, snapshot, toolIdentity } from "./evidence.mjs";
import { analyze, regular, supported } from "./diagnostics.mjs";
import { bindFunctionalEvidence, changedArea, contains, contractCoverage, coverageFor, documentation } from "./coverage.mjs";
import { composeTestEvidence, testResult } from "./test-result.mjs";
import { verifyMilestone, prepareMilestoneSchedule } from "./refactor.mjs";
import { hasMilestoneRequirements } from "./refactor-constraints.mjs";
import { checkEligible } from "./check-schedule.mjs";
import { chargeAnalysis, operationTimeout, timeLeft } from "./execution.mjs";
import { importEvidence } from "./import-evidence.mjs";
import { borrowedFunctionalChecks } from "./functional-receipts.mjs";
import { analyzerOnlyChange, coreOnlyChange, declaredInputs, inputDifferences, pinnedInputs, protectedInputChanges } from "./input-diff.mjs";
import { scopedPytestArgv } from "./plan-check-proposal.mjs";
import { checkoutBytes } from "./task-input.mjs";
import { contractEnvironment, contractIdentity, loadContractEvidence } from "./contract-reuse.mjs";
import { campaignPytestCheck, revisionContext, revisionDeficit } from "./pytest-campaign.mjs";
import { adoptCampaignPython, boundRefusal, observeInputs, repinApprovedCommand, requalificationDigest } from "./requalify.mjs";
import { runContainedContracts, runProjectedContracts } from "./contracts-command.mjs";
import { contractsGate } from "./prerequisite-contracts.mjs";
import { runBoundaryGate } from "./boundary-command.mjs";

const semanticSource = p => supported(p) || /\.(h|hpp|tsx|jsx|mjs|cjs)$/.test(p);
export const testInput = /(?:^|\/)(?:conftest\.py|pytest\.ini|tests?\/.+|test_[^/]+\.py|[^/]+_test\.go|[^/]+\.(?:spec|test)\.[^/]+)$/i;

function semanticStatus(item, required) {
  return !required && ["NOT VERIFIED", "INCONCLUSIVE"].includes(item.status) ? "WARNING" : item.status;
}

async function checkSemantics(task, files, source, checks, options, probe, current) {
  const python = [];
  for (const file of files.filter(semanticSource)) {
    const p = relative(task.root, file);
    let item = task.semantic?.[p];
    // Older receipts may contain Rust PASS from a summary-only OK response.
    // They are not positive evidence under the current freshness contract.
    if (p.endsWith(".rs") && ["PASS", "WARNING"].includes(item?.status) &&
        !boundRustReport(item,task.cwd,file,task.tools?.omp))
      item = { ...item, status: "INCONCLUSIVE", sourceHash: undefined,
        reason: "Rust diagnostic evidence is not bound to the current native API, runtime and checkout" };
    const required = task.policy.requireLsp || item?.required || item?.status === "FAIL";
    const limited = probe === requiredPythonProbe;
    const applicable = probe && (!limited || required && p.endsWith(".py") &&
      (item?.requiredServers ?? item?.server?.split(/,\s*/) ?? []).includes("pyright"));
    const active = applicable && !limited && !required && await activeForFile(task.cwd, file).catch(() => false);
    let freshImportReport;
    if (applicable && (required || active) && (item?.sourceHash !== source || item.status === "FAIL" ||
        p.endsWith(".rs") && !boundRustReport(item,task.cwd,file,task.tools?.omp)))
      item = await probeSemantic(task, { file, p, item, source, probe, onFailure:report=>{freshImportReport=report;}, ...options() });
    const bytes = current.files[p]?.[1];
    const bound = item?.sourceHash === source ||
      item?.fileHash && JSON.stringify(item.fileHash) === JSON.stringify(bytes);
    if (bound) {
      const check = {name:"lsp "+p,...item,status:semanticStatus(item,required),coverage:{type:"semantic",paths:[p]}};
      checks.push(check);
      if (task.catalogRevision && file.endsWith(".py") && item === freshImportReport) python.push({file,check});
    }
    else if (required) checks.push({ name: "lsp " + p, status: "NOT VERIFIED",
      server:item?.server,requiredServers:item?.requiredServers??(item?.required&&item?.server?[item.server]:[]),
      ...(item?.freshnessAttempt && {freshnessAttempt:item.freshnessAttempt}),
      reason: item?.freshnessAttempt?.reason ??
        "Run native LSP diagnostics for this checkout snapshot with the required server and verify again." });
  }
  if (python.length) await qualifyPyrightChecks(task,python,current,source,options);
}

async function probeSemantic(task, { file, p, item, source, probe, onFailure, timeout, signal }) {
  try {
    const deadline = Date.now() + timeout;
    // Allow two bounded pulls for cold/busy native servers, while leaving
    // time for the source snapshot and honoring the parent budget.
    const budget = AbortSignal.timeout(Math.max(1, Math.min(12000, timeout - 1000)));
    const probeSignal = signal ? AbortSignal.any([signal, budget]) : budget;
    const report = await probe(task.cwd, file, probeSignal, task.tools?.omp);
    probeSignal.throwIfAborted();
    if (!report) return item;
    const latest = digest(JSON.stringify(await snapshot(task.cwd, { signal, timeout: Math.max(1, Math.min(3000, deadline - Date.now())) })));
    if (latest !== source) return { status: "NOT VERIFIED", reason: "Source changed during semantic probe" };
    if (p.endsWith(".rs") && ["PASS","WARNING"].includes(report.status) &&
        !boundRustReport(report,task.cwd,file,task.tools?.omp))
      return mergeDiagnostic(item,{...report,status:"INCONCLUSIVE",sourceHash:source,
        reason:"Rust diagnostic freshness evidence missing"});
    const observed = mergeDiagnostic(item, { ...report, sourceHash: source });
    if (report.status === "FAIL") {
      (task.semantic ??= {})[p] = observed;
      onFailure(observed);
    }
    if (p.endsWith(".rs") && report.status === "INCONCLUSIVE" && observed === item)
      return {...observed,freshnessAttempt:{status:report.status,reason:report.reason}};
    return observed;
  } catch (error) {
    return { status: "NOT VERIFIED", sourceHash: source, reason: error.message,
      server: item?.server, required: item?.required || item?.status === "FAIL",
      requiredServers: item?.requiredServers ?? (item?.status === "FAIL" ? item.server?.split(/,\s*/) : undefined) };
  }
}

async function checkScope(task, baseline, current, paths, files, options, checks, run) {
  if (task.experiment) {
    const agrees = Object.entries(task.experiment.files).every(([p, sha]) => current.files[p]?.[1]?.[1] === sha);
    checks.push({ name: "accepted Evolution candidate", status: agrees ? "PASS" : "NOT VERIFIED",
      commit: task.experiment.commit });
  }
  checkProtectedInputs(task, baseline, current, paths, checks);
  // A test of the working tree cannot certify different bytes staged for commit.
  if (current.git && paths.length) await checkIndex(baseline, current, paths, checks, options);
  if (task.refactor || task.refactorFinal) return;
  await checkSize(task, files, checks, run);
  const budgets = Object.keys(current.files).filter(p => basename(p) === ".budget");
  for (const path of budgets) {
    const scope = dirname(path);
    if (paths.some(p => scope === "." || p.startsWith(scope + "/")))
      await run("dl-budget", [join(limits, "dl-budget"), scope], false);
  }
}

async function checkIndex(baseline, current, paths, checks, options) {
  const staged = await execute(["git", "diff", "--cached", "--name-only", "-z"], options());
  if (staged.code) throw new Error("Could not inspect staged paths");
  const index = new Set(staged.stdout.split("\0"));
  const changed = paths.filter(path => index.has(path) ||
    JSON.stringify(current.files[path]?.[0]) !== JSON.stringify(baseline.files[path]?.[0]));
  if (!changed.length) return;
  const worktree = await execute(["git", "diff", "--name-only", "-z"], options());
  if (worktree.code) throw new Error("Could not inspect worktree and index agreement");
  const dirty = new Set(worktree.stdout.split("\0"));
  const mismatch = changed.filter(path => dirty.has(path));
  if (mismatch.length) checks.push({ name: "index differs from tested files", status: "NOT VERIFIED", reason: mismatch.slice(0, 5).join(", ") });
}

function checkProtectedInputs(task, baseline, current, paths, checks) {
  const protectedPaths = [...task.policy.protectedPaths ?? [], ...task.policy.verificationInputs ?? []];
  const modifiedInputs = paths.filter(p => protectedPaths.some(name => contains(name, p)));
  if (modifiedInputs.length)
    checks.push({ name: "approved verification inputs changed", status: "BLOCKED",
      reason: modifiedInputs.join(", "), coverage: { type: "verification-input", paths: modifiedInputs } });
  else if (protectedPaths.length)
    checks.push({ name: "protected verification inputs", status: "PASS",
      coverage: { type: "verification-input", paths: protectedPaths } });
  if (paths.some(p => basename(p) === ".budget" || /^\.performance\/.*\/contract\.json$/.test(p) && baseline.files[p]))
    checks.push({ name: "approved policy changed", status: "BLOCKED" });
}

async function checkSize(task, files, checks, run) {
  const exceptions = task.policy.sizeExceptions ?? {};
  const ordinary = files.filter(p => !Object.hasOwn(exceptions, relative(task.root, p)));
  if (ordinary.length) await run("dl-size", [join(limits, "dl-size"), ...ordinary], false);
  for (const file of files.filter(p => Object.hasOwn(exceptions, relative(task.root, p)))) {
    const status = await run("dl-size " + relative(task.root, file), [join(limits, "dl-size"), file], false);
    const check = checks.at(-1);
    check.exception = exceptions[relative(task.root, file)];
    if (status === "FAIL") check.status = "WARNING";
  }
}

async function nativeReview(task, sources, options) {
  const native = task.policy.native === true;
  const deep = task.policy.requiredAnalyzers?.includes("ast-grep") ?? false;
  if (native && task.policy.projectVenv) {
    const venv = join(task.root, task.policy.projectVenv, "bin");
    options.env = { ...process.env, PATH: venv + ":" + process.env.PATH };
  }
  const java = sources.filter(p => p.endsWith(".java"));
  if (!native || !task.policy.requiredAnalyzers?.includes("infer") || !java.length)
    return analyze(sources, options, native, false, deep);
  const report = await analyze(java, options, true, true);
  report.native_tools.infer = "selected";
  const others = sources.filter(p => !p.endsWith(".java"));
  if (others.length) {
    const more = await analyze(others, options, true, false, deep);
    report.diagnostics.push(...more.diagnostics);
    report.complexity_models = [...report.complexity_models ?? [], ...more.complexity_models ?? []];
    report.symbolic_files = [...report.symbolic_files ?? [], ...more.symbolic_files ?? []];
    report.unavailable_tools = [...new Set([...(report.unavailable_tools ?? []), ...(more.unavailable_tools ?? [])])];
    if (more.python_complexity_context_truncated) report.python_complexity_context_truncated = true;
    if (more.python_complexity_graph_coverage) report.python_complexity_graph_coverage = more.python_complexity_graph_coverage;
    if (more.call_paths_truncated) report.call_paths_truncated = true;
    report.checked_tools.push(...more.checked_tools);
    Object.assign(report.native_tools, more.native_tools);
    report.files += more.files;
  }
  return report;
}

// Optional strict scope is an operator coverage requirement, not a proof of
// total program cost. Incomplete bounded context and unsupported direct
// recursive models cannot be certified in an explicitly selected file.
export function strictSymbolicCoverage(task, sources, data) {
  const paths = sources.map(path => relative(task.root, resolve(task.root, path)))
    .filter(path => task.policy?.complexityStrictPaths?.includes(path));
  if (!paths.length) return;
  const scanned = new Set((data.symbolic_files ?? []).map(path => relative(task.root, resolve(task.root, path))));
  const unavailable = !data.checked_tools?.includes("python-symbolic") ||
    !data.checked_tools?.includes("python-complexity-graph") ||
    !Array.isArray(data.complexity_models) || data.python_complexity_context_truncated;
  const missing = paths.flatMap(path => {
    if (unavailable || !scanned.has(path))
      return [{path, reason:"Incomplete symbolic or project call-graph coverage"}];
    return data.complexity_models.filter(model =>
      relative(task.root, resolve(task.root, model.file)) === path && model.status !== "SOLVED_MODEL")
      .map(model => ({path, symbol:model.symbol, line:model.line, reason:model.reason ?? model.order ?? model.status}));
  });
  return {name:"symbolic complexity coverage", status:missing.length ? "NOT VERIFIED" : "PASS",
    coverage:{type:"static", paths, basis:"restricted direct-recurrence model and bounded listed project context"},
    missing, reason:missing.length ? "Required symbolic model or bounded context incomplete" : undefined};
}

export async function analyzerBatches(sources,size=async path=>(await stat(path)).size){
  const python=sources.filter(p=>p.endsWith(".py")), others=sources.filter(p=>!p.endsWith(".py"));
  const sizes=[];
  for(const path of python)sizes.push(await size(path));
  if(python.length<=128 && sizes.reduce((n,v)=>n+v,0)<=4*1024*1024)return [sources];
  const batches=[], maxBytes=4*1024*1024;
  let batch=[],bytes=0;
  for(const [i,path] of python.entries()){
    const n=sizes[i];
    if(n>maxBytes)throw new Error("Python complexity input exceeds resource limit: "+path);
    if(batch.length===128 || bytes+n>maxBytes){batches.push(batch);batch=[];bytes=0;}
    batch.push(path);bytes+=n;
  }
  if(batch.length)batches.push(batch);
  if(others.length)batches.push(others);
  return batches;
}

function missingAnalyzers(task,sources,data,partitioned=false){
  const required=(task.policy.requiredAnalyzers??[]).filter(name=>name!=="semgrep");
  const languageTools={"ruff":/\.py$/,"python-symbolic":/\.py$/,"python-complexity-graph":/\.py$/,"infer":/\.java$/,"pmd":/\.java$/,"clippy":/\.rs$/,"cargo":/\.rs$/,"eslint":/\.[jt]s$/,"detekt":/\.kt$/,"staticcheck":/\.go$/};
  const missing=required.filter(name=>(!partitioned || !languageTools[name] || sources.some(p=>languageTools[name].test(p))) &&
    !data.checked_tools.includes(name) && data.native_tools?.[name==="clippy"?"cargo":name]!=="selected");
  if(sources.some(p=>/\.(rs|c|cc|cpp|cxx|js|ts|java|go|kt)$/.test(p)) && !data.checked_tools.includes("ast-grep"))missing.push("ast-grep");
  if(sources.some(p=>p.endsWith(".py")))for(const name of ["python-symbolic","python-complexity-graph"])
    if(!data.checked_tools.includes(name))missing.push(name);
  return [...new Set(missing)];
}

// A complete local batch is not necessarily a complete project analysis.
// Keep resource truncation separate from the documented limits of static
// resolution (dynamic dispatch, unsupported CFG, etc.).
export function finalAnalyzerCoverage(sources, report) {
  const missing=[];
  if(sources.some(p=>p.endsWith(".py"))){
    const graph=report.python_complexity_graph_coverage;
    if(!graph || graph.contextTruncated!==false || report.python_complexity_context_truncated)
      missing.push("Python project call graph context incomplete");
  }
  if(sources.some(p=>p.endsWith(".rs")) &&
      (report.call_paths_truncated || !report.checked_tools?.includes("call-paths")))
    missing.push("Rust project call paths incomplete");
  return missing;
}

async function campaignAnalyzerReview(task,sources,options){
  const batches=task.refactorFinal?await analyzerBatches(sources):[sources];
  const reports=[], missing=new Set(), incomplete=new Set();
  for(const batch of batches){
    const report=await nativeReview(task,batch,options());
    if(report.files!==batch.length)throw new Error("Analyzer did not account for every requested source");
    for(const name of missingAnalyzers(task,batch,report,batches.length>1))missing.add(name);
    if(task.refactorFinal)for(const reason of finalAnalyzerCoverage(batch,report))incomplete.add(reason);
    reports.push(report);
  }
  if(reports.length===1)return {data:reports[0],missing:[...missing],incomplete:[...incomplete]};
  const unique=rows=>[...new Map(rows.map(row=>[JSON.stringify(row),row])).values()];
  const data={...reports[0],files:sources.length,
    diagnostics:unique(reports.flatMap(r=>r.diagnostics)),
    complexity_models:unique(reports.flatMap(r=>r.complexity_models??[])),
    symbolic_files:[...new Set(reports.flatMap(r=>r.symbolic_files??[]))],
    checked_tools:[...new Set(reports.flatMap(r=>r.checked_tools))],
    unavailable_tools:[...new Set(reports.flatMap(r=>r.unavailable_tools??[]))],
    native_tools:Object.assign({},...reports.map(r=>r.native_tools??{})),
    python_complexity_context_truncated:reports.some(r=>r.python_complexity_context_truncated),
    call_paths_truncated:reports.some(r=>r.call_paths_truncated),
    python_complexity_graph_coverage:undefined,
    batches:reports.map((r,i)=>({paths:batches[i].map(path=>relative(task.root,path)),checked_tools:r.checked_tools,
      native_tools:r.native_tools,python_complexity_graph_coverage:r.python_complexity_graph_coverage,
      python_complexity_context_truncated:!!r.python_complexity_context_truncated,
      call_paths_truncated:!!r.call_paths_truncated,
      native_growth_coverage:r.native_growth_coverage,rust_recursion_coverage:r.rust_recursion_coverage}))};
  // Keep the global policy requirement as well: splitting must not remove a
  // required tool simply because none of the batches use its language.
  for(const name of missingAnalyzers(task,sources,data))missing.add(name);
  return {data,missing:[...missing],incomplete:[...incomplete]};
}

async function checkAnalyzers(task, sources, options, checks) {
  if (sources.length) {
    try {
      const {data,missing,incomplete} = await campaignAnalyzerReview(task,sources,options);
      const reasons=[...(missing.length?["Required analyzer not installed or unsuccessful: "+missing.join(", ")]:[]),...incomplete];
      checks.push({ name: "dl-analyze", status: reasons.length ? "NOT VERIFIED" :
        data.diagnostics.length || data.unavailable_tools?.length || data.python_complexity_context_truncated ? "WARNING" : "PASS", missing, incomplete, data,
        coverage: { type: "static", paths: sources.map(path => relative(task.root, path)) },
        reason: reasons.length ? reasons.join("; ") : undefined });
      const strict = strictSymbolicCoverage(task, sources, data);
      if (strict) checks.push(strict);
    } catch (error) {
      checks.push({ name: "dl-analyze", status: "NOT VERIFIED", reason: error.message });
    }
  }
}

async function checkContracts(task, paths, checks, run, current, tools, options) {
  const checked = async (name, argv) => {
    const env = contractEnvironment(task, name);
    let identity;
    try { identity = await contractIdentity(task,current,tools,name,argv,env,options()); }
    catch (error) { if (options().signal?.aborted) throw error; }
    const cached = identity && await loadContractEvidence(task,task.contractEvidence,identity,name);
    if (cached) { checks.push(cached); return cached.status; }
    const status = await run(name,argv,true,env);
    if (identity) Object.assign(checks.at(-1),{contractIdentity:identity,contractArgv:argv});
    return status;
  };
  let performance = "NOT APPLICABLE";
  if (task.contract) {
    if (!task.approved) throw new Error(task.contractIssue || "approved contract unavailable");
    const path = task.approved;
    performance = await checked("performance contract", [join(scripts, "dl-perf-gate"), path, "--isolated",
      "--candidate-dir", task.candidate]);
    const contract = await read(path);
    const coverage = contractCoverage(contract.benchmark, task.candidate, task.root, contract.workload);
    checks.at(-1).coverage = coverage;
    if (performance === "PASS" && checks.at(-1).data.status === "VERIFIED")
      checks.push({ name: "approved workload oracle", status: "PASS", coverage: { ...coverage, type: "oracle",
        invariants: [contract.benchmark.oracle?.kind ?? "exact"] } });
  } else if (projectContracts(task, paths)) {
    performance = await checked("approved contracts", [join(scripts, "dl-perf-gate"), "--changed"]);
    for (const report of checks.at(-1).data.contracts ?? []) {
      if (report.status !== "VERIFIED" || !report.scope) continue;
      const { contract, candidate_root, workload } = report.scope;
      const coverage = contractCoverage(report.scope, resolve(task.root, candidate_root), task.root, workload);
      checks.push({ name: "approved workload oracle " + contract, status: "PASS", coverage: { ...coverage, type: "oracle" } });
    }
  }
  return performance;
}

function projectContracts(task, paths) {
  return task.base && (paths.length || task.baselineCapture);
}

export async function verify(task, signal, budget = 20000, probe) {
  const started = Date.now();
  const until = started + Math.min(timeLeft(task, started), budget);
  const options = () => ({ cwd: task.root, signal, deadline: until,
    timeout: Math.min(operationTimeout(task), until - Date.now()) });
  const checks = [];
  let source;
  let workspaceHash;
  let verifiedBytes;
  let paths = [];
  let area = [];
  let tools;
  let stableInputs = false;
  const run = (...args) => record(checks, options, ...args);
  try {
    const initial = await verifiedInputs(task, options());
    const { baseline, current } = initial;
    tools = initial.tools;
    source = digest(JSON.stringify(current));
    workspaceHash = current.fingerprint;
    verifiedBytes = checkoutBytes(current);
    paths = source === task.baselineHash ? [] : changes(baseline, current);
    area = paths.length ? changedArea(paths, { ...baseline.files, ...current.files }) : [];
    observeRoute(task, paths, area);
    const readOnly = !paths.length && task.route?.readOnly && !task.refactor && !task.refactorFinal && !task.baselineCapture;
    if (!readOnly) {
      await reviewChanges(task, { baseline, current, paths, area, source, checks, options, probe, run, tools });
      if (!checks.some(check => check.status === "BLOCKED")) {
        const sameSource = source === digest(JSON.stringify(await snapshot(task.cwd, options())));
        if (!sameSource) checks.push({ name: "workspace changed during verification", status: "NOT VERIFIED" });
        const finalTools = await verifyToolInputs(task, options());
        const sameTools = toolIdentity(tools) === toolIdentity(finalTools) && tools.omp === finalTools.omp;
        if (!sameTools) checks.push({name: "verification inputs changed during check", status: "NOT VERIFIED"});
        stableInputs = sameSource && sameTools;
      }
    }
  } catch (error) {
    checks.push(verificationFailure(error, signal));
  }
  chargeAnalysis(task, started);
  if (signal?.aborted || Date.now() >= until) {
    stableInputs = false;
    checks.push({ name: "verification interrupted", status: signal?.aborted ? "CANCELLED" : "BLOCKED",
      reason: signal?.aborted ? "Cancelled" : "Verification time slice elapsed" });
  }
  return receiptFor(task, checks, area, source, workspaceHash, started, tools, verifiedBytes, stableInputs);
}

function observeRoute(task, paths, area) {
  const changed = area.filter(row => !documentation(row.path));
  if (task.mode === "Standard" && changed.some(row => task.policy.performancePaths?.some(p => contains(p, row.path)))) {
    task.mode = "Performance";
    if (task.route) task.route.mode = task.mode;
  }
  const components = new Set(changed.map(row => row.component));
  if (task.route) {
    task.route.scope = !paths.length ? "read-only" : paths.length === 1 ? "one file" :
      task.route.scope === "project" ? "project" : components.size > 1 ? "multiple components" : "multiple files";
    if (components.size > 1 || changed.some(row => row.interface)) task.route.risk = "high";
    else if (changed.length && task.route.risk === "low") task.route.risk = "medium";
  }
}

// A confirmed algorithmic finding routes a Standard task to performance evidence;
// a bare heuristic warning is surfaced but does not block an otherwise sound change.
export function escalateAlgorithmic(task, checks, area) {
  const analyzer = checks.find(check => check.name === "dl-analyze");
  const changed = new Set(area.filter(row => !documentation(row.path)).map(row => row.path));
  const pathsFor = finding => [...new Set([finding.file, ...finding.related_files ?? []]
    .map(path => relative(task.root, resolve(task.root, path))))];
  const findings = (analyzer?.data?.diagnostics ?? []).filter(finding =>
    finding.category === "algorithmic" && finding.growth?.operation &&
    pathsFor(finding).some(path => changed.has(path)));
  task.route ??= {};
  if (!findings.length) {
    task.route.algorithmic = [];
    return [];
  }
  const wasStandard = task.mode === "Standard";
  task.route.algorithmic = findings.map(finding => {
    const file = relative(task.root, resolve(task.root, finding.file));
    const operation = finding.growth?.operation ?? "work";
    const identity = finding.growth?.collection ? ":" + (finding.symbol ?? "site") +
      (finding.growth.reviewRequired || !finding.symbol ? ":" + (finding.line ?? "unknown") +
        (finding.growth.reviewRequired ? ":" + (finding.range?.startColumn ?? "unknown") : "") : "") +
      ":" + finding.growth.collection : "";
    return {
      id: file + ":" + finding.rule + ":" + operation + identity,
      file, paths: pathsFor(finding), rule: finding.rule, growth: finding.growth,
      confirmed: finding.evidenceLevel && !["HEURISTIC", "INCONCLUSIVE"].includes(finding.evidenceLevel),
      requiresInvestigation: finding.source === "call-paths" || finding.growth?.reviewRequired === true,
    };
  });
  task.route.algorithmicOnly ||= wasStandard;
  if (task.mode === "Standard") task.mode = "Performance";
  task.route.mode = task.mode;
  return task.route.algorithmic;
}

export { invariantRisk };

export function invariantRequirement(risk, checks) {
  const missing = risk.flatMap(row => {
    const obligations = row.obligations ?? [];
    if (!obligations.length) return [{ path: row.path, id: "unclassified-risk" }];
    return obligations.filter(id => !checks.some(check => {
      const coverage = check.coverage;
      if (check.status !== "PASS" || coverage?.type !== "functional") return false;
      if (!coverage.paths?.some(scope => coverage.exact ? scope === row.path : contains(scope, row.path)))
        return false;
      const name = coverage.obligations?.[id];
      return typeof name === "string" && coverage.invariants?.includes(name) &&
        (coverage.execution?.passedNames ?? []).filter(item => item === name).length === 1;
    })).map(id => ({ path: row.path, id }));
  });
  if (!missing.length) return;
  return { name: "stateful pipeline invariants", status: "NOT VERIFIED", missing,
    reason: "Stateful or loss-sensitive paths require targeted invariant evidence: " +
      missing.slice(0, 8).map(row => row.path + " [" + row.id + "]").join(", ") };
}

async function reviewChanges(task, { baseline, current, paths, area, source, checks, options, probe, run, tools }) {
  const files = await regular(task.root, paths);
  const sources = files.filter(supported);
  const final = await prepareMilestoneSchedule(task,current);
  const revisions = revisionContext(task,baseline,current,paths,testInput,final);
  await checkScope(task, baseline, current, paths, files, options, checks, run);
  if (checks.some(check => check.status === "BLOCKED")) return;
  await checkSemantics(task, files, source, checks, options, probe, current);
  await checkAnalyzers(task, sources, options, checks);
  escalateAlgorithmic(task, checks, area);
  if (sources.length && (task.policy.semgrepConfig || task.policy.requiredAnalyzers?.includes("semgrep"))) {
    const check = await checkSemgrep(task, sources, source, options());
    checks.push({ ...check, coverage: { type: "static", paths: check.data?.paths?.scanned ?? [] } });
  }
  if (task.route?.intent === "documentation" && task.base && paths.length <= 12) {
    for (const path of paths.filter(p => p.endsWith(".py"))) {
      const before = baseline.files[path]?.[1];
      const after = current.files[path]?.[1];
      if (typeof before?.[0] === "number" && before[0] === after?.[0] &&
          await samePython(task, path, before[1], options()))
        checks.push({ name: "unchanged Python syntax " + path, status: "PASS",
          coverage: { type: "functional", exact: true, paths: [path], invariants: ["identical Python AST and shebang"] } });
    }
  }
  const imports = importEvidence(task, area, source);
  if (imports) checks.push(imports);
  await checkRequirements(task, area, { source, workspaceHash: current.fingerprint, checks, run, options, current, tools, revisions });
  await verifyMilestone(task, paths, checks, options(), { baseline, current });
}

async function checkRequirements(task, area, { source, workspaceHash, checks, run, options, current, tools, revisions }) {
  const paths = area.map(row => row.path);
  const code = paths.filter(p => !documentation(p));
  if (!task.refactorFinal && !task.baselineCapture && !code.length &&
      (task.route?.readOnly || task.route?.intent === "documentation") && !hasMilestoneRequirements(task)) return;
  await approvedCommands(task, checks, run, area, current, revisions, options);
  revisionDeficit(revisions,checks);
  applyRustCompilerEvidence(checks);
  const performance = await checkContracts(task, paths, checks, run, current, tools, options);
  bindAlgorithmicChecks(task, checks, area);
  if (task.designIssue) checks.push({ name: "design", status: "BLOCKED", reason: task.designIssue });
  let gap = functionalGap(area, checks);
  if (gap) {
    const scope = { source, workspaceHash, testOnly: code.every(path => testInput.test(path)) };
    checks.push(...await borrowedFunctionalChecks(task, gap.missing, scope, options, verifyToolInputs));
    gap = functionalGap(area, checks);
  }
  if (gap) checks.push(gap);
  const risk = await invariantRisk(task, paths, options());
  const invariants = invariantRequirement(risk, checks);
  if (invariants) checks.push(invariants);
  checks.push(...algorithmicDisposition(task, performance, checks));
}

// A confirmed algorithmic finding cannot read PASS with no measurement; an
// unconfirmed heuristic is surfaced as a warning and routed to executable checks.
export function algorithmicDisposition(task, performance, checks = []) {
  if (task.mode === "Standard") return [];
  const result = (task.route?.algorithmic ?? []).flatMap(risk => {
    const accepted = checks.some(check => check.status === "PASS" &&
      check.coverage?.type === "algorithmic" &&
      check.coverage.findings?.includes(risk.id) &&
      (risk.paths ?? [risk.file]).every(path => check.coverage.paths?.includes(path)) &&
      (!risk.growth?.dimension || check.coverage.dimension === risk.growth.dimension) &&
      check.coverage.resolution === "VERIFIED" &&
      (!risk.growth?.reviewRequired || (check.coverage.reviewedGrowth === true &&
        (!(risk.growth.coupledDimensions?.length > 1) ||
          risk.growth.coupledDimensions.every(d => check.coverage.reviewedAxes?.includes(d))) &&
        capEvidence(check.coverage.complexityReview, risk.paths ?? [risk.file], checks) &&
        (risk.growth.resource !== "memory" || check.coverage.reviewedSpace === true))));
    if (accepted) return [];
    return [{ name: "algorithmic disposition " + risk.id,
      status: risk.confirmed || risk.requiresInvestigation ? "NOT VERIFIED" : "WARNING",
      reason: "Unresolved growth risk: " + risk.file + " / " + (risk.growth?.operation ?? "work") +
        (risk.growth?.reviewRequired ? "; remove the risk or supply an approved finite sweep and executed input-cap boundary tests" : ""), risk }];
  });
  if (!task.route?.algorithmicOnly && performance === "NOT APPLICABLE")
    result.push({ name: "approved experimental contract", status: "NOT VERIFIED" });
  return result;
}

function functionalGap(area, checks) {
  const missing = coverageFor(area, checks).filter(row => row.status === "NOT VERIFIED");
  if (!missing.length) return;
  return { name: "functional verification", status: "NOT VERIFIED", missing,
    reason: "Establish scoped functional evidence for " +
      missing.slice(0, 5).map(row => row.interface ? row.path + " [" + row.affectedComponents.join(", ") + "]" : row.path).join(", ") };
}

async function approvedCommands(task, checks, run, area, current, revisions, options) {
  if (task.policy.profile) {
    const spec = task.policy.profile;
    const argv = [join(scripts, "dl-profile"), ...Object.entries(spec.max ?? {}).flatMap(([k,v]) => ["--max", k + "=" + v]),
      spec.metric, "--", ...spec.argv];
    await run("trusted profile", argv, true);
    checks.at(-1).coverage = { type: "resource", workloads: [spec.argv] };
  }
  if (task.policy.tests) {
    await run("functional tests", task.policy.tests, false);
    bindTestEvidence(checks.at(-1), { argv: task.policy.tests, scope: task.policy.testsScope ?? [] });
  }
  for (const step of task.policy.checks ?? []) {
    if (!neededInMilestone(task, step, area)) continue;
    const cwd = resolve(task.root, step.cwd ?? ".");
    if (await realpath(cwd) !== cwd) throw new Error("Approved test directory changed");
    if (step.type === "algorithmic") continue;
    const pytest = await finalCapsuleCheck(task,step,current,revisions,options);
    if (pytest) checks.push(pytest);
    else if (step.campaignCatalog && step.boundaryRuntime) {
      const {result,boundaryBudget}=await runBoundaryGate(task,step,current,options);
      checks.push({...commandEvidence("plan: "+step.name,result,false),executed:true,boundaryBudget});
    }
    else if (step.campaignCatalog && step.contractRuntime) await runProjectedContracts(step,cwd,run);
    else if (step.campaignCatalog && contractsGate(step)) await runContainedContracts(step,cwd,run);
    else await run("plan: " + step.name, step.argv, false, process.env, cwd);
    const result = checks.at(-1);
    if (step.type === "functional" || step.type === "invariant") bindTestEvidence(result, step, task);
    else if (step.type === "rust-compiler") bindRustCompilerEvidence(result,step);
    else if (step.type === "artifact") result.coverage = { type: "artifact", exact: true, paths: step.scope, argv: step.argv,
      requirement: step.requirement, scopeBasis: "approved executable artifact check",
      execution: { exitCode: result.data.code } };
    else result.coverage = { type: step.type ?? "policy", paths: step.scope ?? [], argv: step.argv };
  }
  const composed = composeTestEvidence(task.policy, checks);
  checks.push(...composed);
  bindComposedPolicyTests(task.policy, checks, composed);
}

// A final capsule runs the accepted suites against the integrated checkout.
// Give its isolated startup and tests room without changing explicit limits.
async function finalCapsuleCheck(task,step,current,revisions,options){
  if (!task.refactorFinal || task.operationMs != null || task.policy.operationSeconds != null)
    return campaignPytestCheck(task,step,current,revisions,options);
  const capsuleOptions=()=>{
    const scope=options();
    return {...scope,timeout:Math.min(300000,scope.deadline-Date.now())};
  };
  const first=await campaignPytestCheck(task,step,current,revisions,capsuleOptions);
  const scope=capsuleOptions();
  if(first?.status!=="NOT VERIFIED" || first.reason!=="analysis timeout" || scope.signal?.aborted || scope.timeout<=0)
    return first;
  const second=await campaignPytestCheck(task,step,current,revisions,capsuleOptions);
  return {...second,retriedAfter:"analysis timeout"};
}

// Native Cargo JSON distinguishes a completed compiler invocation from
// an empty success exit. Scope is an explicit operator attestation, not proof
// that every possible cfg or editor buffer was compiled.
export function bindRustCompilerEvidence(result, step) {
  let records;
  try {
    records = (result.data?.stdout ?? "").split("\n").filter(line=>line.trim()).map(line=>JSON.parse(line));
  } catch { records = []; }
  const finished = records.filter(row=>row.reason==="build-finished");
  const targets = records.filter(row=>row.reason==="compiler-artifact" && row.target?.src_path);
  const complete = result.status==="PASS" && result.data?.code===0 &&
    finished.length===1 && finished[0].success===true && targets.length>0 &&
    !records.some(row=>row.reason==="compiler-message" && row.message?.level==="error");
  result.coverage = {type:"semantic-equivalent",exact:true,paths:step.scope,
    server:step.server,argv:step.argv,scopeBasis:"operator-approved Cargo target scope",
    completed:complete,targets:targets.map(row=>({package:row.package_id,source:row.target.src_path,fresh:row.fresh}))};
  if (!complete && result.status==="PASS") {
    result.status="NOT VERIFIED";
    result.reason="No completed Cargo JSON build and target evidence";
  }
}

export function applyRustCompilerEvidence(checks) {
  for (const check of checks) {
    if (!check.name.startsWith("lsp ") || !["INCONCLUSIVE","NOT VERIFIED"].includes(check.status)) continue;
    const path = check.name.slice(4);
    if (!path.endsWith(".rs")) continue;
    const required = check.requiredServers ?? [];
    if (required.some(server=>server!=="rust-analyzer") ||
        check.server && check.server!=="rust-analyzer") continue;
    const evidence = checks.find(row=>row.status==="PASS" && row.coverage?.type==="semantic-equivalent" &&
      row.coverage.completed && row.coverage.server==="rust-analyzer" && row.coverage.paths.includes(path));
    if (!evidence) continue;
    // Keep the original LSP observation explicitly unverified. Only the
    // operator-approved substitute is accepted for this gate obligation.
    check.lspStatus=check.status;
    check.status="NOT APPLICABLE";
    check.equivalentEvidence=evidence.name;
    check.reason="Operator-approved Cargo compiler check passed; Rust LSP freshness remains unverified";
  }
}

// An algorithmic finding is discharged only by a measurement the approved
// producer actually returned, never by the fact that a command exited zero.
// Every distribution must contain an isolated sweep of the approved dimension
// and a matching predeclared growth limit. A correlated multi-axis change cannot
// certify the claimed axis, and exploration samples never discharge a finding.
function growthSweep(scaling, dimension) {
  const settings = scaling.settings ?? {};
  const dimensions = Object.keys(settings.dimensions ?? {});
  const distributions = settings.distributions ?? [];
  if (!dimensions.includes(dimension) || !distributions.length) return false;
  const same = (a,b) => dimensions.every(key => a?.[key] === b?.[key]);
  const rows = (scaling.rows ?? []).filter(row => row.phase === "confirmation" &&
    row.implementation === scaling.choice);
  const limits = (settings.growth_limits ?? []).filter(limit =>
    limit.implementation === scaling.choice && Number.isFinite(limit.from?.[dimension]) &&
    Number.isFinite(limit.to?.[dimension]) && limit.from[dimension] < limit.to[dimension] &&
    dimensions.every(key => key === dimension || limit.from[key] === limit.to[key]));
  return limits.some(limit => distributions.every(distribution => {
    const cohort = rows.filter(row => row.distribution === distribution &&
      dimensions.every(key => key === dimension || row.dimensions?.[key] === limit.from[key]) &&
      Number.isFinite(row[limit.metric]) && row[limit.metric] >= 0);
    const observed = new Set(cohort.map(row => row.dimensions?.[dimension]).filter(Number.isFinite));
    const inRange = [...observed].filter(n => n >= limit.from[dimension] && n <= limit.to[dimension]);
    return inRange.length >= 3 && observed.has(limit.from[dimension]) && observed.has(limit.to[dimension]) &&
      (scaling.checks ?? []).some(check => check.implementation === scaling.choice &&
        check.distribution === distribution && check.metric === limit.metric &&
        same(check.from,limit.from) && same(check.to,limit.to) &&
        check.max_ratio === limit.max_ratio && check.status === "VERIFIED" &&
        Array.isArray(check.interval) && check.interval.length === 2 &&
        check.interval.every(Number.isFinite) && check.interval[1] <= limit.max_ratio);
  }));
}

export function algorithmicCoverage(result, step) {
  const scaling = result?.data?.scaling;
  const measured = result?.status === "PASS" && result.data?.status === "VERIFIED" &&
    step.scope.every(path => result.coverage?.paths?.includes(path)) &&
    scaling?.status === "MEASURED" && scaling?.correctness === "VERIFIED" && scaling.complete === true &&
    growthSweep(scaling,step.dimension);
  const review = step.complexityReview;
  const multi = review?.kind === "bounded-multi-axis";
  const reviewedGrowth = !!(measured && review && boundedSweep(scaling, step.dimension, review));
  const reviewedSpace = reviewedGrowth && boundedSweep(scaling, step.dimension, review, "memory");
  return { type: "algorithmic", paths: step.scope, findings: step.findings,
    dimension: step.dimension, resolution: measured ? "VERIFIED" : "NOT VERIFIED",
    reviewedGrowth, reviewedSpace, ...(reviewedGrowth ? { complexityReview: review,
      ...(multi ? { reviewedAxes: Object.keys(review.maxInputs) } : {}) } : {}) };
}

function bindAlgorithmicChecks(task, checks, area) {
  const measurement = checks.find(check => check.name === "performance contract");
  for (const step of task.policy.checks ?? []) {
    if (step.type !== "algorithmic" || !neededInMilestone(task, step, area)) continue;
    const producer = ["dl-perf-gate", join(scripts, "dl-perf-gate")].includes(step.argv[0]);
    const contractPath = [task.approved, task.contract].filter(Boolean).some(path =>
      resolve(task.root, path) === resolve(task.root, step.argv[1] ?? ""));
    const approved = task.approved && producer && (step.argv.length === 1 || contractPath &&
      (step.argv.length === 2 || JSON.stringify(step.argv.slice(2)) === JSON.stringify(["--isolated", "--candidate-dir", task.candidate])));
    const candidate = approved ? measurement : producer && step.argv.length === 2 ?
      projectAlgorithmicMeasurement(task,checks,step.argv[1]) : undefined;
    const coverage = algorithmicCoverage(candidate, step);
    checks.push({name: "plan: " + step.name, status: coverage.resolution === "VERIFIED" ? "PASS" : "NOT VERIFIED",
      coverage, reason: coverage.resolution === "VERIFIED" ? undefined : "Require approved native contract, exact file scope and complete dimension sweep"});
  }
}

// Project contracts are frozen at task.base, just like a directly adopted
// contract. Only the exact named contract's own executed receipt may discharge
// its risk; the aggregate project's PASS is not a measurement.
function projectAlgorithmicMeasurement(task, checks, path) {
  const name = relative(task.root,resolve(task.root,path));
  if (!/^\.performance\/.+\/contract\.json$/.test(name)) return;
  const group = checks.find(check => check.name === "approved contracts" &&
    check.status === "PASS" && check.data?.status === "VERIFIED" &&
    check.data.approved_revision === task.base);
  const report = group?.data?.contracts?.find(row => row.status === "VERIFIED" &&
    row.scope?.contract === name);
  if (!report) return;
  const coverage = contractCoverage(report.scope,resolve(task.root,report.scope.candidate_root),
    task.root,report.scope.workload);
  if (coverage.exact !== true) return;
  return {status:"PASS",data:report,coverage};
}

export function neededInMilestone(task, check, area) {
  if (!checkEligible(task, check)) return false;
  if (task.refactorFinal) return true;
  const stage = task.refactor?.step;
  if (!stage || !check.scope || stage.checks.includes("plan: " + check.name)) return true;
  const targets = [...stage.scope, ...area.flatMap(row => row.interface ? row.affectedComponents : [row.path])];
  return check.scope.some(scope => targets.some(path => contains(scope, path) || contains(path, scope)));
}

export function bindTestEvidence(check, step, task) {
  // Quiet project defaults can suppress the console summary despite complete native phase records.
  const revision = check.testRevision;
  const count = (step.interfaceWitness || step.inheritedPrerequisite) && basename(step.argv[0]) === "npm" ? "interface" :
    step.requireTestCount ?? Boolean(step.expectedSkipped || step.verifiesSkipped);
  const stats = check.execution ?? (revision ? {source:"pytest phase report",passed:revision.green.executed,incomplete:false,
    passedNames:[...revision.original.nodes,...revision.green.nodes]} : testResult(step.argv, check.data.stdout + "\n" + check.data.stderr,
    count));
  delete check.execution; // Persist structured counts once, under coverage.execution.
  if (step.type === "invariant") bindInvariantEvidence(check, step, stats);
  else if (step.expectedSkipped) bindExpectedSkipped(check, step, stats);
  else if (step.verifiesSkipped) bindIgnoredAudit(check, step, stats);
  else bindFunctionalEvidence(check, step, stats, task);
  // The pinned argv proves identity; the executed argv records the exact
  // scoped command (which may add the addopts reset) without widening it.
  if (check.executedArgv && check.coverage) check.coverage.executedArgv = check.executedArgv;
}

export function bindInvariantEvidence(check, step, stats) {
  check.coverage = { type: "functional", paths: step.scope ?? [], scopeBasis: "operator-attested",
    argv: step.argv, execution: stats, invariants: step.invariants,
    ...(step.obligations && { obligations: step.obligations }) };
  if (check.status !== "PASS" && stats.source === "pytest phase report") return;
  const verified = (step.invariants ?? []).every(name =>
    (stats.passedNames ?? []).filter(item => item === name).length === 1);
  if (check.status === "PASS" && stats.passed > 0 && !stats.incomplete && verified) return;
  check.status = "NOT VERIFIED";
  check.reason = "The invariant run did not pass every approved invariant exactly once.";
}

function bindExpectedSkipped(check, step, stats) {
  const expected = [...step.expectedSkipped].sort();
  const observed = [...(stats.skippedNames ?? [])].sort();
  check.coverage = testStageCoverage(step, "base", stats);
  if (check.status === "PASS" && stats.passed > 0 && JSON.stringify(expected) === JSON.stringify(observed)) {
    check.status = "WARNING";
    check.reason = "Expected ignored tests require the paired audit command.";
    return;
  }
  check.status = "NOT VERIFIED";
  check.reason = "Observed ignored tests do not exactly match the approved identities.";
}

function bindIgnoredAudit(check, step, stats) {
  check.coverage = testStageCoverage(step, "audit", stats);
  const verified = step.verifiesSkipped.every(name => stats.passedNames?.includes(name));
  if (check.status === "PASS" && stats.passed > 0 && !stats.incomplete && verified) return;
  check.status = "NOT VERIFIED";
  check.reason = "The audit run did not pass every approved ignored test.";
}

function testStageCoverage(step, role, stats) {
  return { type: "test-stage", role, testGroup: step.testGroup,
    paths: step.scope, argv: step.argv, execution: stats };
}

function bindComposedPolicyTests(policy, checks, composed) {
  const general = checks.find(check => check.name === "functional tests");
  if (!policy.tests || general?.status !== "NOT VERIFIED") return;
  const observed = testResult(policy.tests, general.data.stdout + "\n" + general.data.stderr, true);
  if (!observed.passed || !observed.incomplete) return;
  for (const suite of composed) {
    const [baseName] = suite.coverage.checks;
    const base = policy.checks.find(step => "plan: " + step.name === baseName);
    const expected = suite.coverage.execution.expectedSkipped;
    if (!base || (base.cwd ?? ".") !== "." || JSON.stringify(base.argv) !== JSON.stringify(policy.tests) ||
        JSON.stringify([...observed.skippedNames].sort()) !== JSON.stringify([...expected].sort())) continue;
    general.status = "WARNING";
    general.reason = "Expected ignored tests are covered by the passing paired split suite.";
    return;
  }
}

async function record(checks, options, name, argv, json, env = process.env, cwd) {
  const execution = options();
  argv = scopedPytestArgv(argv);
  let result;
  try { result = await execute(argv, { ...execution, env, cwd: cwd ?? execution.cwd }); }
  catch (error) {
    if (execution.signal?.aborted) throw error;
    const infrastructure = ["EDQUOT","ENOSPC"].includes(error.code) ||
      /EDQUOT|ENOSPC|disk quota exceeded|no space left on device|owned verifier scratch cleanup pending/i.test(error.message);
    checks.push({ name, status: "NOT VERIFIED", data: { stdout: "", stderr: "",
      ...(infrastructure && {failureKind:"INFRASTRUCTURE",stage:"scratch_supervision",errno:error.code}) },
      reason: error.message });
    return "NOT VERIFIED";
  }
  const check = commandEvidence(name, result, json);
  check.executed = true;
  check.executedArgv = argv;
  checks.push(check);
  return check.status;
}

export function commandEvidence(name, result, json) {
  let status = result.code === 0 ? "PASS" : result.code === 1 ? "FAIL" : "NOT VERIFIED";
  let data = result;
  if (json) {
    try {
      data = JSON.parse(result.stdout);
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("expected JSON object");
    } catch (error) {
      return { name, status: "NOT VERIFIED", data: result,
        reason: ("Invalid verifier JSON (exit " + result.code + "): " + error.message +
          "\n" + (result.stderr || result.stdout || "")).slice(-4000) };
    }
  }
  if (json) status = ({ VERIFIED: "PASS", MEASURED: "PASS", ERROR: "FAIL", "PERFORMANCE REGRESSION": "FAIL" })[data.status] ?? data.status;
  if (!["PASS","FAIL","WARNING","INCONCLUSIVE","NOT APPLICABLE","NOT VERIFIED","BLOCKED","CANCELLED"].includes(status) ||
      result.code && ["PASS","WARNING","NOT APPLICABLE"].includes(status)) status = "NOT VERIFIED";
  return { name, status, data, reason: result.code || !["PASS", "WARNING", "NOT APPLICABLE"].includes(status) ?
    String(data.reason || result.stderr || data.status || result.stdout || "No verdict").slice(-4000) : undefined };
}


// The milestone may own the oracle bytes it declares. Anything else that moves
// stays a protected-input refusal.
export function declaredProtectedInputs(task, protectedInputs) {
  return declaredInputs(task.refactor?.step?.scope ?? [], task.root, protectedInputs);
}

export async function verifyToolInputs(task, options, { coreOnly = false } = {}) {
  const tools = await observeInputs(task, options);
  const coreUpgrade = (task.autonomous || task.nativeGoal) && coreOnlyChange(task.tools, tools);
  if (coreOnly && !coreUpgrade) return tools;
  if (JSON.stringify(pinnedInputs(task.tools)) !== JSON.stringify(pinnedInputs(tools))) {
    const differences = inputDifferences(task.tools, tools);
    const beforeInputs = task.tools.inputs ?? {};
    const afterInputs = tools.inputs ?? {};
    const changedInputs = [...new Set([...Object.keys(beforeInputs), ...Object.keys(afterInputs)])]
      .filter(path => JSON.stringify(beforeInputs[path]) !== JSON.stringify(afterInputs[path]));
    // Protection is pinned with the task: a newly available tool was never part of
    // the approved evidence, while a changed oracle was.
    // An operator policy that stops naming an approved command (for example a
    // venv runner replacing the system Python) re-pins that command in place.
    const repinned = await repinApprovedCommand(task, tools, options);
    if (repinned) {
      if (task.state === "AWAITING_APPROVAL" || task.state === "AWAITING_RESTART") {
        task.state = "IMPLEMENTATION";
        delete task.last;
        delete task.blocker;
        await persist(task);
      }
      return repinned;
    }
    const protectedInputs = protectedInputChanges(task.tools, tools, changedInputs);
    const declared = declaredProtectedInputs(task, protectedInputs);
    if (protectedInputs.length && !declared) {
      // Only an approved executable can be re-pinned. Oracle bytes stay frozen.
      const commands = new Set((task.tools.approvedCommands ?? []).map(row => row.path));
      if (!protectedInputs.every(path => commands.has(path)))
        throw new Error("Protected verification input changed: " + protectedInputs.join(", ") +
          ". Oracle and approved-input changes invalidate the evidence; requalification is blocked.");
      // A missing approved interpreter may be replaced by the command a freshly
      // authorized setup names; the check argv and scope stay the same. This is
      // also the way out of the protected-input approval wait.
      const repinned = await repinApprovedCommand(task, tools, options);
      if (repinned) {
        if (task.state === "AWAITING_APPROVAL" || task.state === "AWAITING_RESTART") {
          task.state = "IMPLEMENTATION";
          delete task.last;
          delete task.blocker;
          await persist(task);
        }
        return repinned;
      }
      const challenge = requalificationDigest(task, tools, changedInputs);
      const error = new Error("Verification inputs changed (" + differences.join("; ") +
        "). Run /deadlion requalify " + challenge + " after reviewing.");
      error.requalification = challenge;
      throw error;
    }
    if (declared) {
      // The milestone explicitly owns these bytes. Record the revision and let
      // the frozen regression proof judge the candidate test against the pinned
      // production bytes; no other protected input may move.
      task.inputRevisions = [...task.inputRevisions ?? [], {
        before: task.tools, after: tools, differences, declared }];
      return tools;
    }
    const configs = new Set([...(task.tools.configs ?? []), ...(tools.configs ?? [])]);
    // A tool that was absent and is now installed adds capability; it cannot
    // change bytes a pinned oracle already covered. Every tool present before
    // must still be byte-identical.
    const beforeTools = pinnedInputs(task.tools).tools ?? {};
    const afterTools = pinnedInputs(tools).tools ?? {};
    const appeared = Object.keys(afterTools).filter(name =>
      (!beforeTools[name] || beforeTools[name].status === "unavailable") && afterTools[name]?.status !== "unavailable");
    const stable = [...new Set([...Object.keys(beforeTools), ...Object.keys(afterTools)])]
      .filter(name => !appeared.includes(name));
    const sameTools = stable.every(name => Object.hasOwn(beforeTools, name) && Object.hasOwn(afterTools, name) &&
      JSON.stringify(beforeTools[name]) === JSON.stringify(afterTools[name]));
    const analyzer = analyzerOnlyChange(task.tools, tools);
    // An analyzer identity is not an oracle. A changed linter/language server is
    // re-pinned in place and the checks rerun; the fresh receipt is the evidence.
    const analyzerOnly = analyzer.analyzerOnly && protectedInputs.length === 0;
    const benign = changedInputs.every(path => configs.has(path)) && sameTools || analyzerOnly;
    if (!coreUpgrade && (tools.core !== task.tools.core || !benign)) {
      if (task.state !== "AWAITING_APPROVAL" && task.state !== "AWAITING_RESTART" &&
          await adoptCampaignPython(task, tools, options)) return tools;
      const challenge = requalificationDigest(task, tools, changedInputs);
      const error = new Error("Verification inputs changed (" + differences.join("; ") +
        "). Run /deadlion requalify " + challenge + " after reviewing.");
      error.requalification = challenge;
      throw error;
    }
    task.inputRevisions = [...task.inputRevisions ?? [], {
      before: task.tools,
      after: tools,
      differences,
      changedInputs,
      cause: coreUpgrade ? "loaded Deadlion Core changed; fresh verification required" :
        appeared.length ? "newly available analyzer: " + appeared.join(", ") :
        analyzerOnly ? "analyzer identity re-pinned automatically: " + analyzer.changed.join(", ") :
        "verifier toolchain or LSP configuration repair",
      baselineHash: task.baselineHash,
    }];
    task.tools = coreUpgrade ? tools : { ...tools, integration: task.tools.integration };
    if (coreUpgrade) {
      delete task.fullGate;
      delete task.contractEvidence;
    }
    if ((coreUpgrade || analyzerOnly) && (task.state === "AWAITING_APPROVAL" || task.state === "AWAITING_RESTART")) {
      task.state = "IMPLEMENTATION";
      delete task.last;
      delete task.blocker;
    }
    for (const item of Object.values(task.semantic ?? {})) {
      if (item.status === "FAIL") item.required = true;
      delete item.sourceHash;
    }
    delete task.semgrep;
    delete task.baselineReceipt;
    await persist(task);
  } else if (JSON.stringify({ ...tools, integration: task.tools.integration }) !== JSON.stringify(task.tools)) {
    // A runtime upgrade is not an oracle/toolchain change. Preserve the task,
    // baseline and historical receipts, but re-observe live semantic evidence.
    const runtimeChanged = tools.omp !== task.tools.omp;
    task.tools = { ...tools, integration: task.tools.integration };
    if (runtimeChanged) {
      for (const item of Object.values(task.semantic ?? {})) {
        if (item.status === "FAIL") item.required = true;
        delete item.sourceHash;
      }
      delete task.fullGate;
    }
    await persist(task);
  }
  return tools;
}

async function verifiedInputs(task, options) {
  // Lifecycle enforcement is decided by the APIs the active runtime exposes, not
  // by its version string: an OMP upgrade must not invalidate a task.
  if (task.enforcement === false)
    throw new Error("OMP lifecycle enforcement is unavailable: required lifecycle APIs are unavailable in the active runtime; use a runtime with the required lifecycle hooks");
  const tools = await verifyToolInputs(task, options);
  const baseline = await read(join(task.directory, "baseline.json"));
  if (task.baselineHash !== digest(JSON.stringify(baseline))) throw new Error("baseline receipt changed");
  const current = await snapshot(task.cwd, options);
  if (baseline.root !== current.root || baseline.git !== current.git) throw new Error("workspace identity changed");
  if (current.git && !task.base && Object.keys(current.files).some(p => p.startsWith(".performance/")))
    throw new Error("approved revision required for project contracts");
  return { baseline, current, tools };
}

function verificationFailure(error, signal) {
  return signal?.aborted ? {name:"verification", status:"CANCELLED", reason:error.message} :
    {name:"verification", status:"NOT VERIFIED", reason:error.message,
      restartRequired:error.restartRequired, requalification:error.requalification ?? null};
}

// An input refusal cannot count as a project check or a baseline measurement.
export function inputPauseReceipt(task, error, signal) {
  if (signal?.aborted || !(error.restartRequired || error.requalification)) throw error;
  return receiptFor(task, [verificationFailure(error, signal)], [], undefined, undefined,
    Date.now(), undefined, undefined, false);
}


// Collection independently binds owner, checkout and budget; validate only the refusal.
export async function validateInputPause(task, report, signal) {
  const evidence = await read(report.receipt);
  if (report.status !== "NOT VERIFIED" || !boundRefusal(task, report, evidence) || signal?.aborted) return false;
  const pause = evidence.checks.find(c => c.name === "verification" && c.status === "NOT VERIFIED" &&
    (c.requalification || c.restartRequired));
  if (!pause || !report.failures.some(c => c.name === pause.name && c.status === pause.status &&
      c.requalification === pause.requalification && c.restartRequired === pause.restartRequired)) return false;
  try { await verifyToolInputs(task, {signal}); }
  catch (error) {
    return !signal?.aborted && (error.requalification ?? null) === (pause.requalification ?? null) &&
      error.restartRequired === pause.restartRequired;
  }
  return false;
}

// Prior versions dropped the structured digest from verification exceptions.
// Never infer the requested operator action from the old diagnostic.
export async function probeLegacyInputs(task, report, signal) {
  if (signal?.aborted || !report?.receiptHash || ["PASS", "CANCELLED"].includes(report.status) ||
      !task.receipts?.includes(report.receipt) || dirname(report.receipt) !== task.directory) return;
  const evidence = await read(report.receipt);
  if (!boundRefusal(task, report, evidence) || !evidence.checks.some(c =>
    c.name === "verification" && c.status === "NOT VERIFIED" && !("requalification" in c) && !c.restartRequired)) return;
  const identity = toolIdentity(task.tools);
  if (task.legacyInputProbe?.hash === report.receiptHash && task.legacyInputProbe.identity === identity)
    return task.legacyInputProbe.report;
  let fresh;
  try { await verifyToolInputs(task, {signal}); }
  catch (error) {
    if (signal?.aborted) throw error;
    if (error.requalification || error.restartRequired) fresh = await inputPauseReceipt(task, error, signal);
  }
  task.legacyInputProbe = {hash:report.receiptHash, identity, report:fresh};
  await persist(task);
  return fresh;
}

