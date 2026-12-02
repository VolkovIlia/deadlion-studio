import { randomUUID } from "node:crypto";
import { cp, mkdir, realpath, readdir, unlink } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { changedArea, contains, documentation, scopeList } from "./coverage.mjs";
import { changes, digest, openTask, persist, read, save, snapshot, stateHome, toolIdentity } from "./evidence.mjs";
import { execute } from "./process.mjs";
import { discover } from "./setup.mjs";
import { ratchet } from "./ratchet.mjs";
export { ratchet } from "./ratchet.mjs";
import { archiveCampaign, checkpoint, finalReceiptStatus, optional, ownerAlive, readyMilestones, recoverReservation, reservation, state, withCampaignLock } from "./refactor-state.mjs";
import { chargeAnalysis, exhausted, executionSnapshot, migrateExecution, operationTimeout, timeLeft } from "./execution.mjs";
import { revalidateBorrowedChecks } from "./functional-receipts.mjs";
import { reconsiderDeferred } from "./deferred-inputs.mjs";
import { applicationTarget, checkRestoreTemps, classifyCandidatePaths, loadCheckpointBytes,
  readBundle, replayMaterialization, saveCheckpointBytes, saveDurable } from "./candidate-bundle.mjs";

import { planSource, revisePlan } from "./refactor-plan.mjs";
import { synchronizeCampaignPolicy } from "./campaign-policy.mjs";
import { scheduledChecks, validateCheckSchedule, eligibleScheduledNames } from "./check-schedule.mjs";
export { parsePlan } from "./refactor-plan.mjs";

const metricsHelper = fileURLToPath(new URL("structural.py", import.meta.url));
export async function structuralMetrics(root, options = {}) {
  const result = await execute(["python3", "-I", metricsHelper], { cwd: root, maxBytes: 32 << 20, ...options });
  if (result.code) throw new Error(result.stderr.trim().split("\n").at(-1));
  return JSON.parse(result.stdout);
}

function ensureStructuralBudget(task, signal, now = Date.now()) {
  if (signal?.aborted) throw new Error("CANCELLED");
  const reason = exhausted(task, now);
  if (reason) throw new Error(reason);
}

function structuralOptions(task, signal, now = Date.now()) {
  ensureStructuralBudget(task, signal, now);
  return { signal, timeout: Math.min(operationTimeout(task), timeLeft(task, now)) };
}

async function captureStructure(task, signal) {
  const started = Date.now();
  const options = structuralOptions(task, signal, started);
  try { return await structuralMetrics(task.root, options); }
  finally { chargeAnalysis(task, started); }
}

export async function activeRefactor(cwd) {
  const where = await execute(["git", "rev-parse", "--show-toplevel"], { cwd, timeout: 2000 });
  if (where.code) throw new Error("Refactoring requires a Git worktree");
  const root = await realpath(where.stdout.trimEnd());
  const directory = join(stateHome(), "refactoring", digest(root));
  const current = await optional(state(directory));
  return { root, directory, current };
}

export async function startRefactor(ctx, plan, task, receipt, autonomous = false, signal) {
  const { root, directory, current } = await activeRefactor(ctx.cwd);
  if (current) throw new Error("A refactoring baseline already exists. See /deadlion refactor report.");
  const spec = await planSource(root, plan);
  validateCheckSchedule(task.policy, spec.steps);
  const { baseline, source, checkout, checkpointHash } = await initialCheckpoint(task, root, spec.path, autonomous);
  const structure = await captureStructure(task, signal).catch(async error => { await persist(task); throw error; });
  const architecture = await discover(root);
  const patch = baseline.base && await execute(["git", "diff", "--no-ext-diff", "--binary", baseline.base, "--"],
    { cwd: root, maxBytes: 32 << 20 });
  if (patch?.code || digest(JSON.stringify(await snapshot(root))) !== checkpointHash)
    throw new Error("Could not capture a stable original checkout");
  const baselineEvidence = receipt && await read(receipt);
  const baselineStatus = captureStatus(baselineEvidence);
  if (!autonomous) task.goal = /^Goal:\s*(.+)$/m.exec(spec.text)?.[1] ?? spec.text.split("\n", 1)[0].replace(/^#+\s*/, "");
  await persist(task);
  const id = randomUUID();
  await withCampaignLock(directory, async () => {
    if (await optional(state(directory))) throw new Error("A campaign is already present");
    if (digest(JSON.stringify(await snapshot(root))) !== checkpointHash)
      throw new Error("The original checkout changed before baseline acceptance");
    ensureStructuralBudget(task, signal);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await save(join(directory, "global.json"), { source, baseline, structure, architecture, receipt,
      baselineStatus, measurements: measurementChecks(baselineEvidence),
      baselineTask: task.directory, trackedPatch: patch?.stdout ?? null });
    const checkpointPath = checkpointHash !== source ? "checkpoint-plan-1.json" : undefined;
    if (checkpointPath) await save(join(directory, checkpointPath), checkout);
    await save(join(directory, "plans", "1.json"), { ...spec, reason: autonomous ? "Initial technical plan" : "Original approval" });
    await save(state(directory), { ...spec, id, goal: task.goal, status: "ACTIVE", revision: 1, root, execution: executionSnapshot(task),
      baseline: source, checkpoint: checkpointHash, checkpointPath, results: {}, milestones: {} });
  });
  return `Campaign ${id} · snapshot ${baseline.base ?? "unborn Git worktree"} · verification ${baselineStatus}`;
}

async function initialCheckpoint(task, root, plan, autonomous) {
  const baseline = await read(join(task.directory, "baseline.json"));
  const source = digest(JSON.stringify(baseline));
  const checkout = await snapshot(root);
  const checkpointHash = digest(JSON.stringify(checkout));
  const protectedPaths = [...task.policy.protectedPaths ?? [], ...task.policy.verificationInputs ?? []];
  const planOnly = autonomous && documentation(plan) && baseline.base === checkout.base &&
    !protectedPaths.some(path => contains(path, plan)) && changes(baseline, checkout).every(path => path === plan);
  if (!baseline.git || !checkout.git || task.root !== root || source !== task.baselineHash || checkpointHash !== source && !planOnly)
    throw new Error("The checkout changed while capturing the global baseline");
  return { baseline, source, checkout, checkpointHash };
}

export async function bindMilestone(ctx, id, task, signal) {
  const { current, root, directory } = await activeRefactor(ctx.cwd);
  if (!current || !Object.hasOwn(current.steps, id)) throw new Error("Unknown milestone " + id);
  const spec = await planSource(root, current.path);
  if (spec.planHash !== current.planHash) throw new Error("Approved refactoring plan changed");
  const step = current.steps[id];
  if (current.results[id] || !step.depends.every(dep => current.results[dep]))
    throw new Error("Milestone is complete or still has unfinished prerequisites");
  const pending = current.reapplied?.[id];
  if (task.baselineHash !== current.checkpoint && (!pending || pending.status !== "APPLIED" ||
      pending.checkpoint !== current.checkpoint || pending.source !== task.baselineHash))
    throw new Error("Working tree changed since the last checkpoint");
  const global = await read(join(directory, "global.json"));
  const origin = await read(join(global.baselineTask, "task.json"));
  if (origin.policyHash !== task.policyHash || JSON.stringify(current.artifactPolicy?.initial??origin.policy) !== JSON.stringify(task.policy))
    throw new Error("Campaign engineering policy changed");
  return withCampaignLock(directory, async () => {
    const latest = await read(state(directory));
    const pending = latest.reapplied?.[id];
    const applied = pending?.status === "APPLIED" && pending.checkpoint === latest.checkpoint && pending.source === task.baselineHash;
    if (latest.status !== "ACTIVE" || (!applied && latest.checkpoint !== task.baselineHash) || latest.planHash !== spec.planHash)
      throw new Error("Campaign changed, is paused, or needs migration");
    if (latest.results[id] || !step.depends.every(dep => latest.results[dep]))
      throw new Error("Milestone or prerequisite state changed");
    if (await optional(reservation(directory))) throw new Error("A milestone is reserved. Resume or recover it.");
    Object.assign(task, latest.execution);
    await synchronizeCampaignPolicy(task,latest);
    validateCheckSchedule(task.policy, latest.steps);
    const missing = unresolvedConstraints(step, task);
    if (missing.length) throw new Error("Milestone constraints NOT VERIFIED: " + missing.join(", "));
    const structure = applied ? await read(join(pending.directory, "structural-baseline.json")) :
      await captureMilestoneStructure(task, latest, directory, signal);
    const tree = await snapshot(root);
    if (digest(JSON.stringify(tree)) !== (applied ? pending.source : latest.checkpoint))
      throw new Error("Working tree changed while binding the milestone");
    if (applied) {
      const original = await checkpoint(directory, latest);
      if (changes(original, tree).some(path => !step.scope.some(scope => contains(scope, path))))
        throw new Error("Reapplied candidate outside milestone scope");
      await cp(join(pending.directory, "checkpoint-bytes"), join(task.directory, "checkpoint-bytes"), { recursive: true, errorOnExist: true, force: false });
      await save(join(task.directory, "baseline.json"), original);
      task.baselineHash = latest.checkpoint;
      task.base = original.base;
    } else await saveCheckpointBytes(task.directory, root, tree, step.scope);
    task.goal = latest.goal ?? task.goal;
    ensureStructuralBudget(task, signal);
    await save(join(task.directory, "structural-baseline.json"), structure);
    const milestone = { directory, campaign: latest.id, id, step, planHash: latest.planHash,
      ...(scheduledChecks(task.policy).length && {eligibleChecks: eligibleScheduledNames(task.policy, latest.steps, id, latest.results)}) };
    await save(join(task.directory, "task.json"), { ...task, refactor: milestone });
    await save(reservation(directory), { id, task: task.id, session: ctx.sessionManager?.getSessionId(),
      checkpoint: latest.checkpoint, status: "PAUSED" });
    return milestone;
  });
}

async function captureMilestoneStructure(task, current, directory, signal) {
  const before = task.analysisMs;
  try { return await captureStructure(task, signal); }
  finally {
    if (before !== task.analysisMs) {
      current.execution = executionSnapshot(task);
      await save(state(directory), current);
    }
  }
}

// Validate the live reservation and approved DAG before any scheduled command
// can execute, including resumed tasks created by an older plugin.
export async function prepareMilestoneSchedule(task) {
  if (!task.refactor || task.refactorFinal || !scheduledChecks(task.policy).length) return;
  const milestone = task.refactor;
  const current = await read(state(milestone.directory));
  const spec = await planSource(task.root, current.path);
  const active = await read(reservation(milestone.directory));
  if (current.id !== milestone.campaign || current.status !== "ACTIVE" ||
      current.planHash !== milestone.planHash || spec.planHash !== milestone.planHash ||
      active.task !== task.id || active.id !== milestone.id || active.owner?.pid !== process.pid ||
      current.checkpoint !== task.baselineHash || current.results[milestone.id] ||
      JSON.stringify(current.steps[milestone.id]) !== JSON.stringify(milestone.step))
    throw new Error("Cannot verify scheduled checks: milestone reservation or approved plan changed");
  validateCheckSchedule(task.policy, current.steps);
  const eligible = eligibleScheduledNames(task.policy, current.steps, milestone.id, current.results);
  if (milestone.eligibleChecks && JSON.stringify(milestone.eligibleChecks) !== JSON.stringify(eligible))
    throw new Error("Milestone check schedule changed since binding");
  milestone.eligibleChecks = eligible;
}

export async function verifyMilestone(task, paths, checks, options, tree) {
  const milestone = task.refactor;
  if (!milestone && !task.refactorFinal) return;
  if (task.refactorFinal) {
    const baseline = await read(join(task.refactorFinal, "global.json"));
    await verifyRatchet(baseline.structure, task, paths, checks, options, tree);
    const current = await read(state(task.refactorFinal));
    for (const step of Object.values(current.steps)) verifyConstraints(step, task, paths, checks);
    return;
  }
  const current = await read(state(milestone.directory));
  const spec = await planSource(task.root, current.path);
  const active = await read(reservation(milestone.directory));
  if (active.task !== task.id || active.owner?.pid !== process.pid || current.id !== milestone.campaign ||
      current.status !== "ACTIVE" || spec.planHash !== milestone.planHash || current.checkpoint !== task.baselineHash)
    throw new Error("Refactoring baseline, plan or active milestone changed");
  const changed = paths;
  const outside = changed.filter(path => !milestone.step.scope.some(scope => contains(scope, path)));
  if (outside.length) checks.push({ name: "milestone scope", status: "NOT VERIFIED", reason: outside.slice(0, 5).join(", ") });
  if (!changed.length) checks.push({ name: "milestone changes", status: "NOT VERIFIED", reason: "No changes from the milestone checkpoint" });
  const original = await read(join(task.directory, "structural-baseline.json"));
  await verifyRatchet(original, task, paths, checks, options, tree);
  verifyConstraints(milestone.step, task, changed, checks);
}

async function verifyRatchet(original, task, paths, checks, options, tree) {
  const measured = await structuralMetrics(task.root, options);
  const violations = ratchet(original, measured, paths, tree);
  checks.push({ name: "structural ratchet", status: violations.some(item => item.status === "FAIL") ? "FAIL" : violations.length ? "INCONCLUSIVE" : "PASS",
    reason: violations.slice(0, 5).map(v => v.name + " " + (v.reason ?? v.baseline + " → " + v.value)).join(", "),
    data: { violations, sloc: measured.sloc, projects: measured.projects,
      measuredFiles: paths.filter(path => measured.files[path] && !measured.files[path].issue) } });
}

export async function finalRefactorTask(ctx) {
  const { directory, current, root } = await activeRefactor(ctx.cwd);
  if (!current || !["ACTIVE", "COMPLETED"].includes(current.status) ||
      Object.keys(current.steps).some(id => !Object.hasOwn(current.results, id)))
    throw new Error("Complete the milestones before verifying the global comparison");
  const plan = await planSource(root, current.path);
  const source = digest(JSON.stringify(await snapshot(root)));
  if (plan.planHash !== current.planHash || source !== current.checkpoint)
    throw new Error("Plan or checkout changed since the final checkpoint");
  for (const result of Object.values(current.results)) {
    const evidence = await read(result.receipt);
    if (evidence.status !== "PASS" || evidence.task !== result.task || evidence.source !== result.source ||
        digest(JSON.stringify(evidence)) !== result.receiptHash)
      throw new Error("A milestone receipt changed");
  }
  const baseline = await read(join(directory, "global.json"));
  const task = await read(join(baseline.baselineTask, "task.json"));
  if (task.baselineHash !== current.baseline || baseline.source !== current.baseline)
    throw new Error("Original refactoring baseline changed");
  migrateExecution(task);
  // A final comparison uses the latest approved policy, not the policy of an
  // earlier milestone. Original receipts and checkpoint hashes stay intact.
  const final={...task,...current.execution,refactorFinal:directory,missionId:current.id,
    finalPlanHash:current.planHash,finalCheckpoint:current.checkpoint};
  await synchronizeCampaignPolicy(final,current);
  validateCheckSchedule(final.policy, current.steps);
  return final;
}

export async function completeMilestone(task, report) {
  return withCampaignLock(task.refactor.directory, () => commitMilestone(task, report));
}

async function commitMilestone(task, report) {
  const { directory, id, campaign, planHash } = task.refactor;
  const current = await read(state(directory));
  const lock = reservation(directory);
  if (current.id !== campaign || current.status !== "ACTIVE" || (await planSource(task.root, current.path)).planHash !== planHash)
    throw new Error("The approved campaign changed before checkpoint acceptance");
  if (current.results[id]?.task === task.id && current.checkpoint === report.source) {
    const active = await read(lock).catch(error => { if (error.code !== "ENOENT") throw error; });
    if (active?.task === task.id) await unlink(lock);
    return;
  }
  const active = await read(lock);
  if (active.task !== task.id || active.owner?.pid !== process.pid || current.checkpoint !== task.baselineHash)
    throw new Error("Cannot advance a changed refactoring checkpoint");
  const tree = await snapshot(task.root);
  if (digest(JSON.stringify(tree)) !== report.source) throw new Error("Working tree changed after milestone verification");
  current.results[id] = { task: task.id, receipt: report.receipt, receiptHash: report.receiptHash,
    source: report.source, paths: report.paths };
  current.checkpoint = report.source;
  current.checkpointPath = "checkpoint-" + id + ".json";
  if (current.reapplied) delete current.reapplied[id];
  current.execution = executionSnapshot(task);
  await save(join(directory, current.checkpointPath), tree);
  await save(state(directory), current);
  await unlink(lock);
}

async function reconcileCheckpoint(ctx) {
  const { directory, root, current } = await activeRefactor(ctx.cwd);
  if (!current) throw new Error("No active refactoring");
  return withCampaignLock(directory, async () => {
    if (await optional(reservation(directory))) throw new Error("Resolve the active milestone before reconciling");
    const entry = await read(state(directory));
    const original = await checkpoint(directory, entry);
    const checkout = await snapshot(root);
    const paths = changes(original, checkout);
    if (paths.some(path => JSON.stringify(original.files[path]?.[1]) !== JSON.stringify(checkout.files[path]?.[1])))
      throw new Error("Checkpoint has changes to tested bytes. Review the checkout before proceeding.");
    if (paths.length) {
      const result = await execute(["git", "diff", "--name-only", "-z"], { cwd: root });
      const dirty = new Set(result.stdout.split("\0"));
      if (result.code || paths.some(path => dirty.has(path)))
        throw new Error("The index has changes that differ from the tested files");
    }
    entry.checkpoint = digest(JSON.stringify(checkout));
    entry.checkpointPath = "checkpoint-reconciled.json";
    await save(join(directory, entry.checkpointPath), checkout);
    await save(state(directory), entry);
    return "Checkpoint reconciled. The original baseline and milestone receipts were preserved.";
  });
}

async function candidateBundle(ctx, value) {
  const { root, directory, current } = await activeRefactor(ctx.cwd);
  if (!current) throw new Error("No active refactoring");
  const entries = Object.entries(current.candidates ?? {}).flatMap(([id, bundles]) => bundles.map(path => [id, path]));
  if (!value) return { root, directory, current, entries };
  const matches = entries.filter(([id, path]) => path === value || basename(path).startsWith(value) || id === value);
  if (!matches.length) throw new Error("Unknown preserved candidate");
  if (matches.length !== 1) throw new Error("Ambiguous candidate; specify its exact bundle ID");
  const [id, path] = matches[0];
  const { manifest, blobs } = await readBundle(path);
  if (!manifest.base || digest(JSON.stringify(manifest.base)) !== manifest.checkpoint)
    throw new Error("Preserved candidate does not record its verified base");
  const step = current.steps[id];
  if (!step) throw new Error("Preserved candidate references an unknown milestone");
  const outside = manifest.paths.filter(item => !step.scope.some(scope => contains(scope, item)));
  if (outside.length)
    throw new Error("Preserved candidate is outside milestone " + id + " scope: " + outside.join(", "));
  const tree = await snapshot(root);
  return { root, directory, current, id, path, manifest, blobs, tree,
    plan: classifyCandidatePaths(manifest.base, manifest.candidate, tree, manifest.paths) };
}

async function reintegrateCandidates(ctx, value) {
  const resolved = await candidateBundle(ctx, value);
  if (resolved.entries)
    return resolved.entries.map(([id, path]) => `${id} ${path}`).join("\n") || "No preserved candidates.";
  return JSON.stringify({ candidate: basename(resolved.path), milestone: resolved.id,
    plan: resolved.plan, applied: false });
}

async function applyCandidate(ctx, value) {
  const workspace = await activeRefactor(ctx.cwd);
  return withCampaignLock(workspace.directory, async () => {
  const resolved = await candidateBundle(ctx, value);
  const { root, directory, current, id, path, manifest, plan } = resolved;
  if (await optional(reservation(directory))) throw new Error("Resolve the active milestone reservation first");
  const pending = current.reapplied?.[id];
  if (pending?.status === "PENDING" && pending.bundle === path)
    return resumeApplication(resolved);
  if (Object.keys(current.reapplied ?? {}).length) throw new Error("Resolve the pending candidate before applying another");
  if (current.milestones?.[id] !== "DEFERRED") throw new Error("Only a deferred milestone candidate can be applied");
  if (digest(JSON.stringify(await snapshot(root))) !== current.checkpoint)
    throw new Error("Checkout changed since the checkpoint; reconcile first");
  const conflicts = plan.filter(row => row.status === "CONFLICT").map(row => row.path);
  if (conflicts.length) throw new Error("Candidate conflicts with the checkpoint: " + conflicts.join(", "));
  const before = await checkpoint(directory, current);
  const origin = await read(join((await read(join(directory, "global.json"))).baselineTask, "task.json"));
  const meter = { ...origin, ...current.execution };
  const backup = join(directory, "reapplications", randomUUID());
  const structure = await captureStructure(meter);
  current.execution = executionSnapshot(meter);
  if (digest(JSON.stringify(await snapshot(root))) !== current.checkpoint)
    throw new Error("Checkout changed while measuring candidate baseline");
  await saveCheckpointBytes(backup, root, before, current.steps[id].scope);
  await saveDurable(join(backup, "structural-baseline.json"), structure);
  const applicable = plan.filter(row => row.status === "APPLICABLE").map(row => row.path);
  const target = applicationTarget(before,manifest.candidate,applicable);
  const entries = manifest.entries.filter(entry=>applicable.includes(entry.path));
  const token = randomUUID();
  await checkRestoreTemps(root,entries,token);
  current.reapplied = { [id]: { directory:backup, checkpoint:current.checkpoint,
    bundle:path, manifestHash:digest(JSON.stringify(manifest)), paths:manifest.paths,
    applicable, target:digest(JSON.stringify(target)), token, status:"PENDING" } };
  await saveDurable(state(directory),current);
  return resumeApplication(resolved);
  });
}

async function resumeApplication({root,directory,current,id,path,manifest,blobs}) {
  const journal = current.reapplied[id];
  if (journal.status !== "PENDING" || journal.bundle !== path ||
      journal.checkpoint !== current.checkpoint || journal.manifestHash !== digest(JSON.stringify(manifest)) ||
      !/^[a-f0-9-]{36}$/.test(journal.token ?? "") ||
      current.milestones?.[id] !== "DEFERRED" ||
      !Array.isArray(journal.applicable))
    throw new Error("Candidate application journal changed; manual recovery required");
  const backup = await loadCheckpointBytes(journal.directory,current.checkpoint);
  const before = await checkpoint(directory,current);
  if (digest(JSON.stringify(backup.tree)) !== digest(JSON.stringify(before)))
    throw new Error("Candidate checkpoint backup changed");
  const plan = classifyCandidatePaths(manifest.base,manifest.candidate,before,manifest.paths);
  if (plan.some(row=>row.status==="CONFLICT") ||
      JSON.stringify(plan.filter(row=>row.status==="APPLICABLE").map(row=>row.path)) !== JSON.stringify(journal.applicable))
    throw new Error("Candidate application scope changed");
  const target = applicationTarget(before,manifest.candidate,journal.applicable);
  if (digest(JSON.stringify(target)) !== journal.target)
    throw new Error("Candidate application target changed");
  const entries = manifest.entries.filter(entry=>journal.applicable.includes(entry.path));
  const after = await replayMaterialization(root,before,target,entries,blobs,journal.token);
  Object.assign(journal,{source:digest(JSON.stringify(after)),status:"APPLIED"});
  await saveDurable(state(directory),current);
  return `Candidate applied but not verified. Run /deadlion refactor retry ${id} then verify.`;
}

async function retryCandidate(ctx, value) {
  const { directory, current } = await activeRefactor(ctx.cwd);
  if (!current) throw new Error("No active refactoring");
  const id = Object.hasOwn(current.steps ?? {}, value) ? value :
    Object.entries(current.candidates ?? {}).find(([, bundles]) =>
      bundles.some(path => basename(path).startsWith(value)))?.[0];
  if (!id) throw new Error("Unknown milestone or preserved candidate");
  return withCampaignLock(directory, async () => {
    const latest = await read(state(directory));
    if (latest.milestones?.[id] !== "DEFERRED") throw new Error("Milestone " + id + " is not deferred");
    if (await optional(reservation(directory))) throw new Error("Resolve the active milestone reservation first");
    const tree = await snapshot(current.root);
    const source = digest(JSON.stringify(tree));
    const pending = latest.reapplied?.[id];
    if (pending && (pending.status !== "APPLIED" || pending.checkpoint !== latest.checkpoint || pending.source !== source))
      throw new Error("Pending candidate is incomplete or changed; repeat /deadlion refactor apply with the same bundle ID to recover, or review conflicting edits.");
    if (!pending && source !== latest.checkpoint)
      throw new Error("Checkout differs from verified checkpoint; apply a preserved candidate first");
    delete latest.blockers?.[id];
    latest.milestones[id] = "READY";
    await save(state(directory), latest);
    return "Milestone " + id + " queued for a fresh attempt.";
  });
}

export async function refactorStatus(ctx, report = false, validate, signal) {
  const { directory, current, root } = await activeRefactor(ctx.cwd);
  if (!current) return "No active refactoring. Use /deadlion refactor start <approved-plan.md>.";
  const active = await optional(reservation(directory));
  const steps = Object.values(current.steps);
  const lines = steps.map(step => `${step.id} ${step.title} · ${current.results[step.id] ? "VERIFIED" :
    active?.id === step.id ? active.status ?? "PAUSED" : current.milestones?.[step.id] ??
      (step.depends.every(dep => current.results[dep]) ? "READY" : "WAITING")}`);
  if (!report) {
    lines.unshift("Campaign " + (current.id ?? "legacy") + " · " + (current.status ?? "ACTIVE"));
    if (current.goal) lines.unshift("Goal " + current.goal);
    if (active?.session) lines.push("OMP session " + active.session);
    const preserved = Object.values(current.candidates ?? {}).flat();
    if (preserved.length) lines.push("Preserved candidates " + preserved.length + " · /deadlion refactor reintegrate");
    return lines.join("\n");
  }
  const baseline = await read(join(directory, "global.json"));
  const tree = await snapshot(root);
  const files = changes(baseline.baseline, tree);
  const source = digest(JSON.stringify(tree));
  const final = await read(join(directory, "final-receipt.json")).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  const evidence = final?.receipt && await read(final.receipt);
  const { structure, structureIssue } = await reportStructure({ baseline, current, final, evidence, source, root, signal });
  const plan = await planSource(root, current.path);
  const { status, staleInputs } = await finalReceiptStatus(current, plan.planHash, source, final, evidence, async () => {
    const task = await finalRefactorTask(ctx);
    const options = { timeout: 5000 };
    const tools = await validate(task, options);
    if (evidence.toolIdentity !== toolIdentity(tools))
      throw new Error("The final receipt predates the loaded verifier. Run /deadlion refactor verify.");
    await revalidateBorrowedChecks(task, evidence, options, validate);
  });
  const result = join(directory, "comparison.json");
  await save(result, { status, base: baseline.baseline.base, source,
    changes: changedArea(files, { ...baseline.baseline.files, ...tree.files }), baselineStatus: baseline.baselineStatus,
    baselineReceipt: baseline.receipt, finalReceipt: final?.receipt,
    mission: { codeVerification: status, externalAcceptance: { status: "NOT_RUN" } }, measurements: { baseline: baseline.measurements, final: measurementChecks(evidence) }, failedChecks: final?.failures, staleInputs,
    sloc: { before: baseline.structure.sloc, after: structure?.sloc },
    before: baseline.structure.projects, after: structure?.projects, structureIssue, milestones: current.results });
  return `${status} code verification · external acceptance NOT_RUN · SLOC ${baseline.structure.sloc} → ${structure?.sloc ?? "NOT MEASURED"}\n${result}`;
}

async function reportStructure({ baseline, current, final, evidence, source, root, signal }) {
  if (evidence?.source === source && final.receiptHash === digest(JSON.stringify(evidence))) {
    const data = evidence.checks?.find(check => check.name === "structural ratchet")?.data;
    if (data) return { structure: data };
  }
  try {
    const task = migrateExecution(await read(join(baseline.baselineTask, "task.json")));
    return { structure: await structuralMetrics(root, structuralOptions({ ...task, ...current.execution }, signal)) };
  } catch (error) {
    return { structureIssue: error.message };
  }
}

async function resolvesWithin(root, path) {
  for (let candidate = path; ; candidate = dirname(candidate)) {
    try { return await realpath(candidate) === candidate; }
    catch (error) { if (error.code !== "ENOENT" || candidate === root) return false; }
  }
}

export async function authorizeRefactorTool(task, event, ctx, edits) {
  const { scope, owners } = task.refactor.step;
  const child = ctx.agent?.kind === "sub";
  const assigned = Object.values(owners).flat();
  if (["edit", "write"].includes(event.toolName)) {
    const root = child ? await realpath(ctx.cwd) : task.root;
    const absolute = edits.map(path => resolve(root, path));
    const paths = absolute.map(path => relative(root, path));
    const allowed = child && Object.hasOwn(owners, ctx.agent.name) ? owners[ctx.agent.name] : child ? [] : scope;
    if (!scopeList(paths) || !paths.every(path => path !== "." &&
        allowed.some(item => contains(item, path)) && (child || !assigned.some(item => contains(item, path) || contains(path, item)))))
      return "Write outside the assigned refactoring scope";
    if (!(await Promise.all(absolute.map(path => resolvesWithin(root, path)))).every(Boolean))
      return "Write through a symlink or unresolved directory in refactoring scope";
  }
  if ((child || assigned.length) && /^(bash|eval|python|patch|apply_patch)$/.test(event.toolName))
    return "Use scoped edit and write tools during delegated refactoring";
  if (event.toolName === "lsp" &&
      !["status", "hover", "diagnostics", "references", "definition", "type_definition", "implementations", "symbols"].includes(event.input?.action))
    return "Refactoring LSP calls must be read-only";
}

export function milestonePrompt(step) {
  if (!step) return "";
  return `Milestone ${step.id}. Changes must stay in ${step.scope.join(", ")}. ` +
    `Expected change ${step.change} Checks ${step.checks.join(", ") || step.verify} ${step.advisory.join(" ")}`;
}

export async function refactorCommand(command, ctx, verify, select, validate, signal) {
  const [, operation = "status", ...words] = command.trim().split(/\s+/);
  const value = words.join(" ");
  if (operation === "start" && value) {
    const baseline = await openTask(ctx, "Capture the engineering baseline.");
    baseline.baselineCapture = true;
    const report = await verify(baseline);
    return startRefactor(ctx, value, baseline, report.receipt, false, signal);
  }
  if (operation === "begin" && /^[A-Z][0-9]+$/.test(value)) {
    select("milestone " + value);
    return "Next prompt will start milestone " + value + ".";
  }
  if (operation === "run") {
    const { current, directory, root } = await activeRefactor(ctx.cwd);
    if (!current || await optional(reservation(directory))) throw new Error("Resolve the current reservation first");
    await reconsiderDeferred(directory, root, signal);
    const [first] = readyMilestones(await read(state(directory)));
    if (!first) throw new Error("No ready milestones. Review /deadlion refactor status");
    select("campaign " + first.id);
    return "Next prompt will run the campaign from " + first.id + ".";
  }
  if (operation === "verify") return finalizeCampaign(ctx, verify, validate, signal);
  if (operation === "reconcile") return reconcileCheckpoint(ctx);
  if (operation === "reintegrate") return reintegrateCandidates(ctx, value);
  if (operation === "apply") return applyCandidate(ctx, value);
  if (operation === "retry") return retryCandidate(ctx, value);
  if (["plan", "status", "report"].includes(operation)) return refactorStatus(ctx, operation === "report", validate, signal);
  return manageCampaign(ctx, operation, value, select, signal);
}

async function finalizeCampaign(ctx, verify, validate, signal) {
  const { directory } = await activeRefactor(ctx.cwd);
  return withCampaignLock(directory, async () => {
    if (await optional(reservation(directory))) throw new Error("Resolve the active milestone before final verification");
    const final = await finalRefactorTask(ctx);
    const result = await verify(final);
    await saveCampaignFinal(final, result);
    return refactorStatus(ctx, true, validate, signal);
  });
}

export async function saveCampaignFinal(task, report) {
  const directory = task.refactorFinal;
  const current = await read(state(directory));
  const plan = await planSource(task.root, current.path);
  if (current.id !== task.missionId || current.planHash !== task.finalPlanHash || current.planHash !== plan.planHash ||
      current.checkpoint !== task.finalCheckpoint || report.status === "PASS" && current.checkpoint !== report.source)
    throw new Error("Plan or checkpoint changed during final verification");
  await save(join(directory, "final-receipt.json"), report);
  current.status = report.status === "PASS" ? "COMPLETED" : "ACTIVE";
  current.finalPlanHash = plan.planHash;
  current.execution = executionSnapshot(task);
  await save(state(directory), current);
}

async function manageCampaign(ctx, operation, value, select, signal) {
  const workspace = await activeRefactor(ctx.cwd);
  const { directory, current } = workspace;
  if (operation === "history") {
    const parent = join(dirname(directory), "history", basename(directory));
    const archives = await readdir(parent).catch(error => { if (error.code !== "ENOENT") throw error; return []; });
    return archives.map(id => join(parent, id)).join("\n") || "No archived campaigns.";
  }
  if (!current) throw new Error("Start or select a refactoring campaign first");
  if (operation === "recover" || operation === "cancel" && value !== "campaign")
    return recoverReservation(workspace, operation, ctx, select);
  if (operation === "revise") return revisePlan(workspace, value);
  const transition = await withCampaignLock(directory, async () => {
    const latest = await read(state(directory));
    const active = await optional(reservation(directory));
    if (await ownerAlive(active?.owner)) throw new Error("Stop the active verification first");
    if (operation === "archive") {
      if (active) throw new Error("Resolve the milestone reservation before archiving");
      return { message: await archiveCampaign({ directory, current: latest }) };
    }
    const status = campaignTransition(latest, active, operation, value);
    if (operation === "resume" && active && active.session === ctx.sessionManager?.getSessionId())
      select("recover " + active.task);
    await save(state(directory), { ...latest, id: latest.id ?? randomUUID(), status });
    return { status };
  });
  if (transition.status && operation === "resume")
    await reconsiderDeferred(directory, workspace.root, signal);
  return transition.message ?? "Campaign " + transition.status;
}

function campaignTransition(current, active, operation, value) {
  if (operation === "pause" && current.status === "ACTIVE") return "PAUSED";
  if (operation === "resume" && current.status === "PAUSED") return "ACTIVE";
  if (operation === "cancel" && value === "campaign" && !active && current.status !== "ARCHIVED") return "CANCELLED";
  throw new Error("Allowed operations are pause, resume, recover, cancel, revise, verify, reconcile, reintegrate, apply, retry, archive, history and report.");
}

function measurementChecks(evidence) {
  return evidence?.checks?.filter(item => item.data?.metrics || item.data?.resources || item.data?.contracts || item.data?.scaling)
    .map(({ name, status, data }) => ({ name, status, data })) ?? [];
}

function captureStatus(evidence) {
  if (!evidence || evidence.status !== "PASS") return evidence?.status ?? "NOT VERIFIED";
  const functional = evidence.checks.filter(check => check.status === "PASS" &&
    ["functional", "artifact"].includes(check.coverage?.type) &&
    check.coverage.paths?.length);
  return functional.some(check => check.coverage.paths.includes(".")) ? "PASS" :
    functional.length ? "SCOPED PASS" : "NOT VERIFIED";
}

function unresolvedConstraints(step, task) {
  const checks = new Set((task.policy.checks ?? []).map(check => "plan: " + check.name));
  if (task.policy.tests && task.policy.testsScope) checks.add("functional tests");
  if (Object.keys(task.policy.profile?.max ?? {}).length) checks.add("trusted profile");
  if (task.approved) checks.add("performance contract");
  if (task.base) checks.add("approved contracts");
  if ([task.policy.protectedPaths, task.policy.verificationInputs].some(paths => paths?.length))
    checks.add("protected verification inputs");
  checks.add("structural ratchet");
  for (const name of step.required ?? []) {
    if (!name.startsWith("plan: ")) continue;
    const command = task.policy.checks?.find(check => name === "plan: " + check.name);
    if (!command?.type || command.type === "policy" || /^(?:true|echo|printf|:)$/.test(basename(command.argv[0])))
      checks.delete(name);
  }
  return [...step.unsupported, ...step.checks.filter(name => !checks.has(name))];
}

function verifyConstraints(step, task, paths, checks) {
  const missing = unresolvedConstraints(step, task);
  const scope = paths.filter(path => !documentation(path) && step.scope.some(allowed => contains(allowed, path)));
  for (const name of step.checks) {
    const policyCheck = task.policy.checks?.find(item => name === "plan: " + item.name);
    const check = policyCheck?.testGroup ?
      checks.find(item => item.name === "composed functional suite " + policyCheck.testGroup && item.status === "PASS") :
      checks.find(item => item.name === name && item.status === "PASS");
    if (!matchesConstraint(name, check, scope.length ? scope : step.scope, task)) missing.push(name);
  }
  const unique = [...new Set(missing)];
  if (unique.length) checks.push({ name: "required constraints " + step.id, status: "NOT VERIFIED",
    reason: unique.join(", ") });
  else if (step.checks.length) checks.push({ name: "required constraints " + step.id, status: "PASS",
    requirements: step.checks, paths: paths.filter(path => step.scope.some(scope => contains(scope, path))) });
}

function matchesConstraint(name, check, paths, task) {
  if (!check) return false;
  if (name === "trusted profile")
    return Object.keys(task.policy.profile?.max ?? {}).every(key => Number.isFinite(check.data?.metrics?.[key]));
  if (name === "performance contract") return check.data?.status === "VERIFIED";
  if (name === "approved contracts") return check.data?.status === "VERIFIED" &&
    Boolean(check.data.contracts?.length) && check.data.contracts.every(contract => contract.status === "VERIFIED");
  if (["functional", "artifact"].includes(check.coverage?.type))
    return paths.every(path => check.coverage.paths?.some(scope =>
      check.coverage.exact ? scope === path : contains(scope, path)));
  if (name.startsWith("plan: ")) {
    const policy = task.policy.checks?.find(item => name === "plan: " + item.name);
    return Boolean(policy && JSON.stringify(policy.argv) === JSON.stringify(check.coverage?.argv));
  }
  return true;
}
