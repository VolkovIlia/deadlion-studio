import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execute } from "./process.mjs";
import { discover, projectPolicy } from "./setup.mjs";
import { scopeList, OBLIGATIONS } from "./coverage.mjs";
import { validMultiReview, validSingleReview } from "./complexity-review.mjs";
import { sameCargoAudit } from "./test-result.mjs";
import { executionLimits, exhausted, migrateExecution, operationTimeout, timeLeft } from "./execution.mjs";
import { pinnedInputs } from "./input-diff.mjs";
import { missingVerifier, verifierMoved } from "./runtime.mjs";

export const scripts = fileURLToPath(new URL("../skills/performance/scripts/", import.meta.url));
export const limits = fileURLToPath(new URL("../skills/suckless-code/scripts/", import.meta.url));
const workspace = fileURLToPath(new URL("workspace.py", import.meta.url));
const capabilities = fileURLToPath(new URL("capabilities.py", import.meta.url));
export const digest = data => createHash("sha256").update(data).digest("hex");
// Receipts bind verification inputs, not the OMP runtime that produced them.
export const toolIdentity = (tools = {}) =>
  digest(JSON.stringify({ ...pinnedInputs(tools), integration: tools.integration }));
export function verificationContext(task) {
  return digest(JSON.stringify({ baseline: task.baselineHash, policy: task.policy, approved: task.approvalHash,
    candidate: task.candidate, contract: task.contract, semantic: task.semantic ?? {}, experiment: task.experiment,
    mode:task.mode, baselineReceipt:task.baselineReceipt, designIssue:task.designIssue,
    plan:task.refactor?.planHash, eligibleChecks:task.refactor?.eligibleChecks,
    annotationRecovery:task.refactor?.annotationRecovery,
    refactorFinal:task.refactorFinal, finalOracleReviewHash:task.finalOracleReviewHash, baselineCapture:task.baselineCapture,
    mission: task.refactor?.campaign ?? task.missionId ?? task.id, milestone: task.refactor?.id }));
}
// A discovered project policy is data, never implicit executable authority.
export async function effectivePolicy(task) {
  const path = join(task.root ?? task.cwd ?? ".", ".deadlion", "policy.json");
  let present = false;
  try { await lstat(path); present = true; }
  catch (error) { if (error.code !== "ENOENT") return policyIdentity(task, path, "UNAVAILABLE"); }
  return policyIdentity(task, path, present ?
    (task.policyFile && resolve(task.policyFile) === resolve(path) ? "OPERATOR_APPROVED" : "INACTIVE") : "ABSENT");
}

function policyIdentity(task, path, status) {
  return { source: task.policySource ?? (task.policyFile ? "operator file" :
      task.policy?.setupApproval ? "approved setup" : "none"),
    hash: digest(JSON.stringify(task.policy ?? {})), operatorFile: task.policyFile ?? null,
    operatorFileHash: task.policyHash ?? null, projectPolicy: {path, status},
    checks: (task.policy?.checks ?? []).map(check => ({name:check.name,type:check.type,scope:check.scope})),
    revisions: task.policyRevisions?.length ?? 0 };
}

export const stateHome = () => join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "deadlion");

export async function save(path, data) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = path + "." + randomUUID();
  await writeFile(temporary, JSON.stringify(data), { mode: 0o600 });
  await rename(temporary, path);
}

export async function snapshot(cwd, options = {}) {
  const result = await execute(["python3", "-I", workspace], { maxBytes: 64 << 20, ...options, cwd });
  if (missingVerifier(result)) throw verifierMoved();
  if (result.code) throw new Error(result.stderr.trim() || "snapshot failed");
  return Object.defineProperty(JSON.parse(result.stdout), "fingerprint", { value: digest(result.stdout) });
}

let runtimeCache;
export async function inventory(cwd, policy = {}, options = {}) {
  const previous = runtimeCache;
  const result = await execute(["python3", "-I", capabilities, JSON.stringify(policy),
    JSON.stringify(previous?.key ?? null)], { ...options, cwd });
  if (missingVerifier(result)) throw verifierMoved();
  if (result.code) throw new Error(result.stderr);
  const {ompKey, ...observed} = JSON.parse(result.stdout);
  if (!Object.hasOwn(observed, "omp")) observed.omp = previous.version;
  runtimeCache = ompKey ? {key: ompKey, version: observed.omp} : undefined;
  return observed;
}

export async function integrationFingerprint() {
  const result = await execute(["python3", "-I", capabilities, "--integration"], { timeout: 3000 });
  if (missingVerifier(result)) throw verifierMoved();
  if (result.code) throw new Error("Cannot identify the loaded Deadlion verifier");
  return result.stdout.trim();
}

export async function incremental(task, signal) {
  const result = await execute(["python3", "-I", workspace, task.directory, task.scanCursor ?? ""],
    { cwd: task.root, timeout: Math.min(2000, timeLeft(task)), signal });
  if (missingVerifier(result)) throw verifierMoved();
  if (result.code) throw new Error(result.stderr);
  const batch = JSON.parse(result.stdout);
  task.scanCursor = batch.cursor;
  return batch.paths;
}

export async function samePython(task, path, digest, options) {
  const result = await execute(["python3", "-I", workspace, "--same-python", task.base, path, digest], options);
  if (missingVerifier(result)) throw verifierMoved();
  return result.code === 0 && JSON.parse(result.stdout);
}

export function changes(before, after) {
  return [...new Set([...Object.keys(before.files), ...Object.keys(after.files)])].filter(
    p => JSON.stringify(before.files[p]) !== JSON.stringify(after.files[p]));
}

function initialIntent(prompt) {
  const rules = [
    ["research", /\b(prove|investigate|research|evaluate|analy[sz]e)\b|докажи|исследуй|проанализируй/i],
    ["explanation", /\b(explain|discuss|describe|summarize)\b|объясни|расскажи|обсуди|опиши/i],
    ["documentation", /\b(readme|documentation|comments?|typo)\b|документац|комментари|опечатк/i],
    ["experimentation", /\b(run|start|launch|enable)\s+(?:an?\s+)?autoresearch\b|запусти.{0,20}autoresearch/i],
    ["optimization", /\b(optimi[sz]e|speed up|reduce (?:latency|memory|allocations))\b|оптимизируй|ускорь|сократи.{0,15}(?:памят|аллокац)/i],
    ["refactoring", /\brefactor\w*\b|рефактор/i],
    ["architecture", /\b(redesign|rearchitect)\b|перепроектируй|измени архитектуру/i],
    ["fix", /\b(fix|repair)\b|исправь/i],
    ["implementation", /\b(implement|add|replace|write|change|update)\b|реализуй|добавь|замени|напиши|измени/i],
  ];
  const first = rules.map(([name, pattern]) => [name, prompt.search(pattern)])
    .filter(([, index]) => index >= 0).sort((a, b) => a[1] - b[1])[0]?.[0];
  const docs = rules[2][1].test(prompt);
  const readOnly = ["explanation", "research"].includes(first) ||
    /without (?:changing|editing|modifying)|без (?:изменений|правок|редактирования)/i.test(prompt);
  return readOnly ? first === "explanation" ? "explanation" : "research" :
    docs && ["fix", "implementation", "documentation"].includes(first) ? "documentation" : first ?? "implementation";
}

export function classify(prompt, policy = {}, contract = false) {
  const intent = initialIntent(prompt);
  const readOnly = intent === "explanation" || intent === "research";
  const requested = intent === "experimentation" ? "Evolution" : intent === "optimization" ? "Performance" : "Standard";
  const modes = ["Standard", "Performance", "Research", "Evolution"];
  const mode = readOnly || intent === "documentation" ? "Standard" :
    modes[Math.max(modes.indexOf(requested), modes.indexOf(policy.mode), contract ? 1 : 0)];
  return { intent, mode, readOnly, risk: readOnly || intent === "documentation" ? "low" :
    ["architecture", "experimentation"].includes(intent) ? "high" : "medium",
    scope: readOnly ? "read-only" : /\b(entire|whole|large.scale)\b|масштабн|весь проект/i.test(prompt) ? "project" : "unknown" };
}

async function taskPolicyInput(cwd, origin) {
  const configured = process.env.DL_ENGINEERING_POLICY;
  const policyFile = configured ? resolve(cwd, configured) : origin?.policyFile;
  if (origin && policyFile !== origin.policyFile)
    throw new Error("Campaign policy file differs from the original selection");
  const bytes = policyFile && await readFile(policyFile);
  const policyHash = bytes ? digest(bytes) : undefined;
  if (origin && policyHash !== origin.policyHash)
    throw new Error("Campaign policy file changed since the original baseline");
  return { policyFile, policyHash, bytes };
}

export async function openTask(ctx, prompt, campaignOrigin, signal) {
  const start = Date.now();
  const baseline = await snapshot(ctx.cwd, {signal});
  await pinRevision(baseline, ctx.cwd);
  const id = randomUUID();
  const directory = join(stateHome(), id);
  const { policyFile, policyHash, bytes: approvedPolicy } = await taskPolicyInput(ctx.cwd, campaignOrigin);
  const policy = await selectPolicy(baseline.root, approvedPolicy);
  const modes = ["Standard", "Performance", "Research", "Evolution"];
  validatePolicy(policy, modes, baseline.files);
  if (policy.checks?.some(check=>Object.hasOwn(check,'interfaceWitness')))
    throw new Error('Interface witness metadata must come from a reviewed campaign selection');
  if (policyFile && policy.autonomousPlanChecks && (await realpath(policyFile)).startsWith(baseline.root + "/"))
    throw new Error("An unattended campaign grant must come from outside the project checkout");
  const route = classify(prompt, policy, Boolean(process.env.DL_PERF_CONTRACT));
  const { intent: kind, mode } = route;
  const contracts = Object.keys(baseline.files).filter(p => /^\.performance\/.*\/contract\.json$/.test(p));
  const contract = mode !== "Standard" && process.env.DL_PERF_CONTRACT ? resolve(ctx.cwd, process.env.DL_PERF_CONTRACT) :
    mode !== "Standard" && contracts.length === 1 ? resolve(baseline.root, contracts[0]) : undefined;
  const task = { id, directory, cwd: ctx.cwd, root: baseline.root, base: baseline.base, git: baseline.git,
    kind, mode, route, policy, policyFile, policyHash,
    policySource: policyFile ? "operator file" : policy.setupApproval ? "approved setup" : "none",
    contract, candidate: resolve(ctx.cwd, process.env.DL_PERF_CANDIDATE_DIR || "."),
    goal: prompt, started: start, ...executionLimits(policy, start), executionVersion: 1,
    corrections: 0, state: "INITIALIZED", receipts: [] };
  if (policy.semgrepConfig) {
    policy.semgrepConfig = resolve(task.root, policy.semgrepConfig);
    task.semgrepConfigHash = digest(await readFile(policy.semgrepConfig));
  }
  if (baseline.git) {
    const branch = await execute(["git", "symbolic-ref", "-q", "HEAD"], {cwd:ctx.cwd});
    task.checkoutBranch = branch.code === 0 ? branch.stdout.trim() : null;
  }
  task.usage = { cached: 0, input: 0, output: 0 };
  task.baselineHash = digest(JSON.stringify(baseline));
  task.tools = await inventory(task.root, policy, {signal, timeout: Math.min(operationTimeout(task), timeLeft(task))});
  await save(join(directory, "baseline.json"), baseline);
  if (contract) await freezeContract(task);
  await freezeWorkloads(task);
  await persist(task);
  return task;
}

async function selectPolicy(root, approvedPolicy) {
  if (!approvedPolicy) return projectPolicy(root, stateHome());
  const policy = JSON.parse(approvedPolicy);
  if (policy.trustProject === true && !policy.tests && !policy.checks?.length)
    policy.tests = (await discover(root)).policy.tests;
  return policy;
}

export async function approvalHash(task, options) {
  const directory = task.approvalDirectory ?? join(task.directory, "approved");
  return digest(JSON.stringify((await snapshot(directory, options)).files));
}

// A contract that arrives after implementation edits is frozen at a reviewed
// revision and adopted by an explicit operator challenge, never silently.
export function contractChallenge(task, proposal) {
  return digest(JSON.stringify({ task: task.id, baseline: task.baselineHash, programBase: task.base,
    previous: task.approvalHash ?? null, fixtureRevision: proposal.revision, path: proposal.path,
    frozenHash: proposal.frozenHash, reason: proposal.reason }));
}

const pendingSaves = new WeakMap();
export function persist(task) {
  const pending = pendingSaves.get(task);
  const next = (pending?.catch(() => {}) ?? Promise.resolve()).then(() => save(join(task.directory, "task.json"), task));
  pendingSaves.set(task, next);
  return next;
}
export const read = async path => JSON.parse(await readFile(path, "utf8"));

async function freezeWorkloads(task) {
  const spec = task.policy.evolution;
  if (task.mode !== "Evolution" || !spec) return;
  if (!spec.train || !spec.holdout || resolve(task.root, spec.train) === resolve(task.root, spec.holdout))
    throw new Error("Evolution requires distinct approved training and holdout contracts");
  task.workloads = {};
  for (const role of ["train", "holdout"]) {
    const directory = join(task.directory, role);
    await mkdir(directory, { mode: 0o700 });
    task.workloads[role] = await freezeInputs(task, resolve(task.root, spec[role]), directory);
  }
}

export async function freezeContract(task, revision = task.base) {
  try {
    const frozen = await freezeInputs(task, task.contract, task.directory, revision);
    task.approved = frozen.path;
    task.approvalHash = frozen.hash;
    task.approvalDirectory = join(frozen.directory, "approved");
    if (!process.env.DL_PERF_CANDIDATE_DIR && !process.env.DL_PERF_CONTRACT) {
      const record = await read(task.approved);
      task.candidate = resolve(task.root, record.benchmark?.candidate_root ?? dirname(task.contract));
      if (task.candidate !== task.root && !task.candidate.startsWith(task.root + "/"))
        throw new Error("invalid candidate_root");
    }
  } catch (error) { delete task.approved; task.contractIssue = error.message; }
}

export async function freezeInputs(task, contract, directory, fixtureRevision = task.base) {
  const helper = fileURLToPath(new URL("approved.py", import.meta.url));
  const result = await execute(["python3", "-I", helper, task.root, contract, fixtureRevision || "", directory],
    { cwd: task.cwd });
  if (result.code) throw new Error(result.stderr.trim().split("\n").at(-1));
  return { path: JSON.parse(result.stdout), directory, hash: await approvalHash({ directory }) };
}

export function validatePolicy(policy, modes, files) {
  if (policy.isolatedCheckout !== undefined && (typeof policy.isolatedCheckout !== "string" || !policy.isolatedCheckout.startsWith("/")))
    throw new Error("isolatedCheckout must name the operator-owned absolute checkout path");
  if (policy.mode && !modes.includes(policy.mode)) throw new Error("invalid engineering mode");
  const argv = a => Array.isArray(a) && a.length && a.every(s => typeof s === "string" && s.length);
  if (policy.autonomousPlanChecks !== undefined) {
    const g = policy.autonomousPlanChecks;
    if (!g || typeof g.root !== "string" || !g.root.startsWith("/") || !scopeList([g.plan]) ||
        !g.plan.endsWith(".md") || Object.keys(g).some(k => !["root","plan","scripts"].includes(k)) ||
        g.scripts !== undefined && (!Array.isArray(g.scripts) || !g.scripts.every(argv)))
      throw new Error("autonomousPlanChecks requires a checkout root, an exact Markdown plan path and optional script argv arrays");
  }
  if (policy.tests && !argv(policy.tests)) throw new Error("tests must be argv");
  if (policy.checks && (!Array.isArray(policy.checks) || !policy.checks.every(c => c?.name && argv(c.argv))))
    throw new Error("plan checks require names and executable argv");
  validateCoveragePolicy(policy);
  if (policy.sizeExceptions && Object.entries(policy.sizeExceptions).some(([p, reason]) =>
    typeof reason !== "string" || !reason.trim() || resolve("/", p).slice(1) !== p))
    throw new Error("size exceptions require project-relative file names and a justification");
  if (policy.protectedPaths && (!Array.isArray(policy.protectedPaths) || policy.protectedPaths.some(name =>
    typeof name !== "string" || !Object.keys(files).some(p => p === name || p.startsWith(name + "/")))))
    throw new Error("missing protected verification input");
}

function validateCoveragePolicy(policy) {
  validateTestScope(policy);
  validateCheckScopes(policy);
  validateCheckSchedules(policy);
  validateArtifactScopes(policy);
  validateRustCompilerChecks(policy);
  validateAlgorithmicChecks(policy);
  validateInvariantChecks(policy);
  validateSplitGroups(policy);
  validateUniqueChecks(policy);
  validateAdditionalScopes(policy);
}

function validateTestScope(policy) {
  if (policy.testsScope !== undefined && (!policy.tests || !scopeList(policy.testsScope)))
    throw new Error("testsScope requires tests and normalized project-relative paths");
}

function validateCheckScopes(policy) {
  if (policy.checks?.some(check => check.scope !== undefined && !scopeList(check.scope)))
    throw new Error("check scope requires normalized project-relative paths");
  if (policy.checks?.some(check => check.cwd !== undefined && !scopeList([check.cwd])))
    throw new Error("check cwd requires a normalized project-relative path");
}

function validateCheckSchedules(policy) {
  for (const check of policy.checks ?? []) {
    if (check.eligibleFrom === undefined) continue;
    if (!["functional", "invariant"].includes(check.type) || !scopeList(check.scope) ||
        typeof check.eligibleFrom !== "string" || !/^[A-Z][0-9]+$/.test(check.eligibleFrom))
      throw new Error("eligibleFrom requires a functional or invariant check, scoped paths and a milestone ID");
  }
}

function validateArtifactScopes(policy) {
  if (policy.checks?.some(check => check.type === "artifact" &&
      (!scopeList(check.scope) || check.scope.includes(".") || typeof check.requirement !== "string" ||
       !check.requirement.trim() || /^(?:true|echo|printf|:)$/.test(basename(check.argv[0])))))
    throw new Error("artifact checks require exact project-relative paths, a verifiable requirement and an executable command");
}

// An operator can explicitly approve a compiler-equivalent check for the
// named Rust files. It does not certify language-server freshness or all cfgs.
export const rustCompilerArgv = ["cargo","check","--workspace","--all-targets","--offline","--message-format=json"];
function validateRustCompilerChecks(policy) {
  for (const check of policy.checks ?? []) {
    if (check.type !== "rust-compiler") continue;
    if (!scopeList(check.scope) || check.scope.some(path=>!path.endsWith(".rs")) ||
        check.server !== "rust-analyzer" || (check.cwd ?? ".") !== "." ||
        JSON.stringify(check.argv) !== JSON.stringify(rustCompilerArgv))
      throw new Error("Rust compiler equivalence requires exact Rust files, rust-analyzer and the approved workspace cargo check command");
  }
}

function validateAlgorithmicChecks(policy) {
  for (const check of policy.checks ?? []) {
    if (check.type !== "algorithmic") continue;
    const findings = check.findings;
    if (!scopeList(check.scope) || !Array.isArray(findings) || !findings.length ||
        findings.some(name => typeof name !== "string" || !name.trim()) || new Set(findings).size !== findings.length ||
        typeof check.dimension !== "string" || !check.dimension.trim() ||
        !Array.isArray(check.argv) || !check.argv.length || check.argv.some(arg => typeof arg !== "string" || !arg) ||
        /^(?:true|echo|printf|:)$/.test(basename(check.argv[0])))
      throw new Error("algorithmic checks require a scope, unique findings, a growth dimension and an executable measurement");
    const review = check.complexityReview;
    if (review !== undefined) {
      const single = review?.kind === "bounded-workload" && Number.isSafeInteger(review.maxInput) &&
        review.maxInput >= 4 && typeof review.reason === "string" && review.reason.trim();
      const multi = validMultiReview(review) && Object.hasOwn(review.maxInputs, check.dimension);
      if ((!single && !multi) || check.scope.includes("."))
        throw new Error("complexity review requires exact scope, a maximum measured input and operator justification");
      // Read legacy single-axis policies without granting or inventing cap evidence.
      if (multi || "capCheck" in review || "capInvariants" in review) {
        const cap = policy.checks.find(c=>c.type==="invariant"&&c.name===review.capCheck);
        if ((!multi && !validSingleReview(review)) || !cap || !check.scope.every(path=>cap.scope?.includes(path)) ||
            !review.capInvariants.every(name=>cap.invariants?.includes(name)))
          throw new Error("complexity review requires an independent scoped input-cap invariant check with exact boundary test names");
      }
    }
  }
}

function validateInvariantChecks(policy) {
  for (const check of policy.checks ?? []) {
    if (check.type !== "invariant") continue;
    const names = check.invariants;
    if (!scopeList(check.scope) || !Array.isArray(names) || !names.length ||
        names.some(name => typeof name !== "string" || !name.trim()) || new Set(names).size !== names.length ||
        /^(?:true|echo|printf|:)$/.test(basename(check.argv[0])))
      throw new Error("invariant checks require a scope, unique nonempty invariant names and an executable command");
    if (check.obligations !== undefined) {
      const entries = check.obligations && typeof check.obligations === "object" && !Array.isArray(check.obligations)
        ? Object.entries(check.obligations) : null;
      if (!entries || !entries.length || entries.some(([id, name]) =>
        !OBLIGATIONS.includes(id) || typeof name !== "string" || !names.includes(name)))
        throw new Error("invariant obligations must map known obligation IDs to approved invariant names");
    }
  }
}

function validateSplitGroups(policy) {
  const groups = new Map();
  for (const check of policy.checks ?? []) {
    if (check.testGroup === undefined && check.expectedSkipped === undefined && check.verifiesSkipped === undefined) continue;
    addSplitCheck(groups, check);
  }
  for (const [name, checks] of groups) {
    validateSplitPair(name, checks);
  }
}

function addSplitCheck(groups, check) {
  const valid = check.type === "functional" && typeof check.testGroup === "string" &&
    /^[A-Za-z0-9._-]{1,80}$/.test(check.testGroup) && scopeList(check.scope) &&
    Boolean(check.expectedSkipped) !== Boolean(check.verifiesSkipped);
  if (!valid)
    throw new Error("split test evidence requires a named functional group, scope and one complementary role");
  const names = check.expectedSkipped ?? check.verifiesSkipped;
  if (!Array.isArray(names) || !names.length || names.some(name => typeof name !== "string" || !name.trim()) ||
      new Set(names).size !== names.length)
    throw new Error("split test evidence requires unique nonempty test identities");
  const entries = groups.get(check.testGroup) ?? [];
  entries.push(check);
  groups.set(check.testGroup, entries);
}

function validateSplitPair(name, checks) {
  const base = checks.find(check => check.expectedSkipped);
  const audit = checks.find(check => check.verifiesSkipped);
  if (checks.length !== 2 || !base || !audit ||
      JSON.stringify([...base.expectedSkipped].sort()) !== JSON.stringify([...audit.verifiesSkipped].sort()) ||
      JSON.stringify([...base.scope].sort()) !== JSON.stringify([...audit.scope].sort()) ||
      (base.cwd ?? ".") !== (audit.cwd ?? ".") || base.eligibleFrom !== audit.eligibleFrom ||
      !sameCargoAudit(base.argv, audit.argv))
    throw new Error("split test group " + name + " requires matching Cargo targets and working directory with an --ignored audit");
}

function validateUniqueChecks(policy) {
  if (policy.checks && new Set(policy.checks.map(c => c.name)).size !== policy.checks.length)
    throw new Error("check names must be unique");
}

function validateAdditionalScopes(policy) {
  for (const name of ["verificationInputs", "performancePaths", "complexityStrictPaths"])
    if (policy[name] !== undefined && !scopeList(policy[name]))
      throw new Error(name + " requires normalized project-relative paths");
  if (policy.complexityStrictPaths?.some(path => !path.endsWith(".py")))
    throw new Error("complexityStrictPaths currently requires exact Python source files");
}

export async function restoreTask(ctx, entry, { allowMoved = false } = {}) {
  const previous = ctx.sessionManager?.getBranch().filter(e => e.type === "custom" && e.customType === entry).at(-1);
  if (!previous) return;
  if (previous.data.campaign) return { campaign: previous.data.campaign, directory: previous.data.directory };
  const task = await read(join(previous.data.directory, "task.json"));
  if (task.id !== previous.data.id || task.directory !== previous.data.directory ||
      (task.cwd !== ctx.cwd && (!allowMoved || task.refactor)))
    throw new Error("Stored task does not match this OMP session");
  return migrateExecution(task);
}

export function resumeTask(task, selection) {
  if (!["resume", "continue"].includes(selection) && process.env.DL_RESUME_TASK !== "1")
    throw new Error("Use /deadlion new, continue or resume for the unfinished task");
  const reason = exhausted(task);
  if (reason) throw Object.assign(new Error(reason), { budget: true });
  task.state = "INITIALIZED";
}

async function pinRevision(baseline, cwd) {
  const base = process.env.DL_PERF_BASE;
  if (base) {
    const resolved = await execute(["git", "rev-parse", "--verify", "--end-of-options", base + "^{commit}"], { cwd });
    if (resolved.code) throw new Error("approved base revision unavailable");
    baseline.base = resolved.stdout.trim();
  }
}
