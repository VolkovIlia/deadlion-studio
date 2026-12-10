import { finalOracleReviewHash } from "./final-oracle-review.mjs";
import { randomUUID } from "node:crypto";
import { mkdir, realpath, readdir, unlink } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { changedArea, contains, documentation, scopeList } from "./coverage.mjs";
import { changes, digest, openTask, persist, read, save, snapshot, toolIdentity, verificationContext } from "./evidence.mjs";
import { execute } from "./process.mjs";
import { discover } from "./setup.mjs";
export { ratchet } from "./ratchet.mjs";
import { activeRefactor, archiveCampaign, assertCampaignSelection, campaignWorkspace, checkpoint, finalReceiptStatus, matchesReservation,
  optional, ownerAlive, readyMilestones, recoverReservation, reservation, state, withCampaignLock } from "./refactor-state.mjs";
export { activeRefactor } from "./refactor-state.mjs";
import { executionSnapshot, migrateExecution, operationTimeout } from "./execution.mjs";
import { revalidateBorrowedChecks } from "./functional-receipts.mjs";
import { revalidatePyright } from "./qualified-pyright.mjs";
import { reconsiderDeferred } from "./deferred-inputs.mjs";
export { bindMilestone, createBoundMilestone } from "./refactor-bind.mjs";
import { captureStructure, ensureStructuralBudget, structuralCheck, structuralMetrics, structuralOptions } from "./refactor-metrics.mjs";
export { structuralMetrics } from "./refactor-metrics.mjs";
import { applyCandidate, reconcileCheckpoint, reintegrateCandidates, retryCandidate } from "./refactor-candidates.mjs";
import { verifyConstraints } from "./refactor-constraints.mjs";
import { authorizeCampaignRun, selectManualMilestone } from "./campaign-replay.mjs";

import { planSource, revisePlan } from "./refactor-plan.mjs";
import { synchronizeCampaignPolicy } from "./campaign-policy.mjs";
import { scheduledChecks, validateCheckSchedule, eligibleScheduledNames } from "./check-schedule.mjs";
import { campaignPreflight } from "./mission-preflight.mjs";
import { explicitPytestFiles } from "./plan-check-proposal.mjs";
import { installStandingGrant } from "./campaign-automation.mjs";
import { launchProposal } from "./campaign-bootstrap.mjs";
export { parsePlan } from "./refactor-plan.mjs";

const maxPatchBytes = 32 * 1024 * 1024;

export async function startRefactor(ctx, plan, task, receipt, autonomous = false, signal, inspected) {
  const { root, directory, current } = await activeRefactor(ctx.cwd);
  if (current) throw new Error("A refactoring baseline already exists. See /deadlion refactor report.");
  const spec = await planSource(root, plan);
  if (inspected && spec.text !== inspected.text) throw new Error("Plan changed during campaign preflight");
  validateCheckSchedule(task.policy, spec.steps);
  const frozen = await initialCheckpoint(task, root, spec.path, autonomous, signal);
  if (!frozen) throw new Error("The checkout changed while capturing the global baseline");
  const { baseline, source, checkout, checkpointHash } = frozen;
  const structure = await captureStructure(task, signal).catch(async error => { await persist(task); throw error; });
  const architecture = await discover(root);
  const patch = baseline.base && await execute(["git", "diff", "--no-ext-diff", "--binary", baseline.base, "--"],
    { cwd: root, maxBytes: maxPatchBytes });
  if (patch?.code || digest(JSON.stringify(await snapshot(root))) !== checkpointHash)
    throw new Error("Could not capture a stable original checkout");
  const baselineEvidence = receipt && await read(receipt);
  const baselineStatus = captureStatus(baselineEvidence);
  if (!autonomous) task.goal = /^Goal:\s*(.+)$/m.exec(spec.text)?.[1] ?? spec.text.split("\n", 1)[0].replace(/^#+\s*/, "");
  await persist(task);
  const id = randomUUID();
  await withCampaignLock(directory, async () => {
    if (await optional(state(directory))) throw new Error("A campaign is already present");
    if (digest(JSON.stringify(await snapshot(root))) !== checkpointHash || (await planSource(root, spec.path)).text !== spec.text)
      throw new Error("The original checkout changed before baseline acceptance");
    ensureStructuralBudget(task, signal);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await save(join(directory, "global.json"), { source, baseline, structure, architecture, receipt,
      baselineStatus, measurements: measurementChecks(baselineEvidence),
      baselineTask: task.directory, trackedPatch: patch?.stdout ?? null });
    const checkpointPath = checkpointHash !== source ? "checkpoint-plan-1.json" : undefined;
    if (checkpointPath) await save(join(directory, checkpointPath), checkout);
    await save(join(directory, "plans", "1.json"), { ...spec, reason: autonomous ? "Initial technical plan" : "Original approval" });
    const registered = { ...spec, id, goal: task.goal, status: "ACTIVE", revision: 1, root, execution: executionSnapshot(task),
      selection: { kind: autonomous ? "campaign" : "manual", session: ctx.sessionManager?.getSessionId() },
      baseline: source, checkpoint: checkpointHash, checkpointPath, results: {}, milestones: {} };
    if (autonomous) registered.bootstrapVersion = 1;
    const proposal = autonomous && launchProposal(task, spec, baseline);
    if (proposal) {
      if (proposal.unsupported.length) throw new Error(proposal.unsupported.join("\n"));
      await installStandingGrant(task, registered, baseline, proposal, signal);
    }
    await save(state(directory), registered);
  });
  return `Campaign ${id} · snapshot ${baseline.base ?? "unborn Git worktree"} · verification ${baselineStatus}`;
}

export async function initialCheckpoint(task, root, plan, autonomous, signal, original) {
  const baseline = original ?? await read(join(task.directory, "baseline.json"));
  const source = digest(JSON.stringify(baseline));
  const checkout = await snapshot(root,{signal});
  const checkpointHash = digest(JSON.stringify(checkout));
  const protectedPaths = [...task.policy.protectedPaths ?? [], ...task.policy.verificationInputs ?? []];
  const planOnly = autonomous && documentation(plan) && baseline.base === checkout.base &&
    !protectedPaths.some(path => contains(path, plan)) && changes(baseline, checkout).every(path => path === plan);
  if (!baseline.git || !checkout.git || task.root !== root || source !== task.baselineHash || checkpointHash !== source && !planOnly)
    return;
  return { baseline, source, checkout, checkpointHash };
}


// Validate the live reservation and approved DAG before any scheduled command
// can execute, including resumed tasks created by an older plugin.
export async function prepareMilestoneSchedule(task,tree) {
  if (task.refactorFinal) return prepareFinalSchedule(task,tree);
  if (!task.refactor) return;
  const milestone = task.refactor;
  const current = await read(state(milestone.directory));
  const spec = await planSource(task.root, current.path);
  const active = await read(reservation(milestone.directory));
  if (!matchesReservation(current, active, task) || spec.planHash !== milestone.planHash || spec.text !== current.text ||
      active.annotationRecovery !== milestone.annotationRecovery || current.pendingRestore ||
      active.owner?.pid !== process.pid || current.results[milestone.id] ||
      JSON.stringify(current.steps[milestone.id]) !== JSON.stringify(milestone.step))
    throw new Error("Cannot verify scheduled checks: milestone reservation or approved plan changed");
  await synchronizeCampaignPolicy(task,current,milestone.id,tree,true);
  if (!scheduledChecks(task.policy).length) return;
  validateCheckSchedule(task.policy, current.steps);
  const eligible = eligibleScheduledNames(task.policy, current.steps, milestone.id, current.results);
  if (milestone.eligibleChecks && JSON.stringify(milestone.eligibleChecks) !== JSON.stringify(eligible))
    throw new Error("Milestone check schedule changed since binding");
  milestone.eligibleChecks = eligible;
}

async function prepareFinalSchedule(task,tree) {
  const current=await read(state(task.refactorFinal));
  const plan=await planSource(task.root,current.path);
  if (!sameFinalCampaign(current,task) || current.checkpoint!==task.finalCheckpoint ||
      plan.text!==current.text || plan.planHash!==current.planHash)
    throw new Error("Final comparison no longer matches the registered plan, campaign or checkpoint");
  if (current.checkCatalog || task.catalogRevision) await synchronizeCampaignPolicy(task,current,undefined,tree,true);
  task.finalOracleReviewHash=finalOracleReviewHash(current);
  if (current.checkCatalog) return checkMilestoneReceipts(current,task);
}

export async function verifyMilestone(task, paths, checks, options, tree) {
  const milestone = task.refactor;
  if (!milestone && !task.refactorFinal) return;
  if (task.refactorFinal) {
    const baseline = await read(join(task.refactorFinal, "global.json"));
    const current = await read(state(task.refactorFinal));
    const relocationScopes=Object.values(current.results).map(result=>result.paths);
    checks.push(await structuralCheck(baseline.structure,task,paths,options,{...tree,relocationScopes}));
    await synchronizeCampaignPolicy(task,current,undefined,tree.current,true);
    for (const step of Object.values(current.steps)) verifyConstraints(step, task, paths, checks);
    return;
  }
  const current = await read(state(milestone.directory));
  const spec = await planSource(task.root, current.path);
  const active = await read(reservation(milestone.directory));
  if (active.task !== task.id || active.owner?.pid !== process.pid || current.id !== milestone.campaign ||
      current.status !== "ACTIVE" || spec.planHash !== milestone.planHash || spec.text !== current.text ||
      active.annotationRecovery !== milestone.annotationRecovery || current.checkpoint !== task.baselineHash)
    throw new Error("Refactoring baseline, plan or active milestone changed");
  const changed = paths;
  const outside = changed.filter(path => !milestone.step.scope.some(scope => contains(scope, path)));
  if (outside.length) checks.push({ name: "milestone scope", status: "NOT VERIFIED", reason: outside.slice(0, 5).join(", ") });
  if (!changed.length) checks.push({ name: "milestone changes", status: "NOT VERIFIED", reason: "No changes from the milestone checkpoint" });
  const original = await read(join(task.directory, "structural-baseline.json"));
  checks.push(await structuralCheck(original,task,paths,options,tree));
  verifyConstraints(milestone.step, task, changed, checks);
}

export async function finalRefactorTask(ctx, expected) {
  const workspace = await campaignWorkspace(ctx.cwd);
  return withCampaignLock(workspace.directory, () => prepareFinal(ctx, workspace, expected));
}

async function prepareFinal(ctx, { directory, root }, expected) {
  const current = await read(state(directory));
  assertCampaignSelection(ctx, directory, current, expected, Boolean(expected));
  if (current.root !== root || await optional(reservation(directory)))
    throw new Error("Resolve the active milestone before final verification");
  if (!["ACTIVE", "COMPLETED"].includes(current.status) ||
      Object.keys(current.steps).some(id => !Object.hasOwn(current.results, id)))
    throw new Error("Complete the milestones before verifying the global comparison");
  const plan = await planSource(root, current.path);
  const source = digest(JSON.stringify(await snapshot(root)));
  if (plan.planHash !== current.planHash || plan.text !== current.text || source !== current.checkpoint)
    throw new Error("Plan or checkout changed since the final checkpoint");
  await checkMilestoneReceipts(current);
  const baseline = await read(join(directory, "global.json"));
  const task = await read(join(baseline.baselineTask, "task.json"));
  if (task.baselineHash !== current.baseline || baseline.source !== current.baseline)
    throw new Error("Original refactoring baseline changed");
  migrateExecution(task);
  // A final comparison uses the latest approved policy, not the policy of an
  // earlier milestone. Original receipts and checkpoint hashes stay intact.
  const final={...task,...current.execution,refactorFinal:directory,missionId:current.id,
    finalSession:expected ? ctx.sessionManager.getSessionId() : undefined,
    finalPlanHash:current.planHash,finalRevision:current.revision,finalCheckpoint:current.checkpoint};
  await synchronizeCampaignPolicy(final,current);
  validateCheckSchedule(final.policy, current.steps);
  return final;
}

async function checkMilestoneReceipts(current,final) {
  const revisions = new Map();
  revisions.latest = new Map();
  revisions.history = new Map();
  revisions.executions = new Map();
  revisions.order = new Map();
  revisions.reviews = (current.finalOracleReviews?.entries??[]).map(row=>row.proposal)
    .filter(row=>row.checkpoint===current.checkpoint && row.revision===current.revision);
  for (const [id,result] of Object.entries(current.results)) {
    const evidence = await read(result.receipt);
    if (evidence.status !== "PASS" || evidence.task !== result.task || evidence.source !== result.source ||
        digest(JSON.stringify(evidence)) !== result.receiptHash)
      throw new Error("A milestone receipt changed");
    if(final){
      const scope=evidence.receiptScope;
      if(evidence.stableInputs!==true || scope?.kind!=="CHANGED_SCOPE" || scope.mission!==current.id ||
         scope.task!==result.task || scope.baselineHash!==evidence.baselineHash ||
         JSON.stringify(evidence.paths)!==JSON.stringify(result.paths) || JSON.stringify(scope.changedPaths)!==JSON.stringify(result.paths))
        throw new Error("Invalid accepted milestone scope: "+id);
      const tree=await read(join(final.refactorFinal,"checkpoint-"+id+".json"));
      if(tree.root!==current.root || digest(JSON.stringify(tree))!==result.source)throw new Error("Accepted checkpoint changed: "+id);
      revisions.order.set(result.source,revisions.order.size);
      const coverage=new Map((evidence.coverage??[]).filter(c=>c.status==="VERIFIED").map(c=>[c.path,c]));
      const successful=new Set((evidence.checks??[]).filter(c=>c.status==="PASS" && c.executed && !c.reusedEvidence).map(c=>c.name));
      for(const path of result.paths){
        const names=(coverage.get(path)?.evidence??[]).filter(c=>c.applicability==="APPLICABLE" && successful.has(c.check)).map(c=>c.check);
        const identity=tree.files[path]?.[1];
        const replacements=(evidence.checks??[]).flatMap(check=>{
          const proof=check.testRevision;
          if(!names.includes(check.name) || !proof || JSON.stringify(proof.files?.[path])!==JSON.stringify(identity))return [];
          return (proof.replaced??[]).filter(node=>node.startsWith(path+"::") && proof.red?.nodes?.includes(node));
        });
        const row={id,task:result.task,checkpoint:evidence.baselineHash,source:result.source,identity,checks:names,replacements};
        if(!revisions.history.has(path))revisions.history.set(path,[]);
        revisions.history.get(path).push(row);revisions.latest.set(path,row);
      }
      for(const check of evidence.checks??[])if(successful.has(check.name) && check.coverage?.execution?.source==="pytest phase report"){
        const args=check.coverage.argv??[];
        const targets=args[1]==="-m" && args[2]==="pytest"?explicitPytestFiles(args.slice(3)):undefined;
        const pins=Object.fromEntries([...(targets??[])].map(path=>[path,tree.files[path]?.[1]]));
        const previous=revisions.executions.get(check.name);
        revisions.executions.set(check.name,{nodes:[...new Set([...(previous?.nodes??[]),...(check.coverage.execution.passedNames??[])])],
          source:result.source,pins});
      }
    }
    for (const check of evidence.checks ?? []) {
      if (check.status === "PASS" && check.testRevision)
        revisions.set(check.name,{...check.testRevision, task:result.task,checkpoint:evidence.baselineHash,source:result.source});
      if (final && check.pyrightQualification && (check.status==="PASS" || check.status==="WARNING")) {
        const p=check.coverage.paths[0], previous=final.semantic?.[p];
        (final.semantic ??= {})[p]={...previous,required:true,sourceHash:undefined,
          requiredServers:[...new Set([...previous?.requiredServers??[],...check.requiredServers??[]])]};
      }
    }
  }
  return revisions;
}

export async function completeMilestone(task, report) {
  return withCampaignLock(task.refactor.directory, () => commitMilestone(task, report));
}

async function commitMilestone(task, report) {
  const { directory, id, campaign, planHash } = task.refactor;
  const current = await read(state(directory));
  const lock = reservation(directory);
  const spec = await planSource(task.root, current.path);
  if (current.id !== campaign || current.status !== "ACTIVE" || spec.planHash !== planHash || spec.text !== current.text)
    throw new Error("The approved campaign changed before checkpoint acceptance");
  if (current.results[id]?.task === task.id && current.checkpoint === report.source) {
    const active = await optional(lock);
    if (active?.task === task.id) await unlink(lock);
    return;
  }
  const active = await read(lock);
  if (!matchesReservation(current, active, task) || active.owner?.pid !== process.pid)
    throw new Error("Cannot advance a changed refactoring checkpoint");
  const tree = await snapshot(task.root);
  if (digest(JSON.stringify(tree)) !== report.source) throw new Error("Working tree changed after milestone verification");
  await verifyAcceptanceInputs(current,active,task,report,tree);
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

async function verifyAcceptanceInputs(current,active,task,report,tree) {
  await assertCatalogReceipt(current,task,report,tree);
  if (active.annotationRecovery !== task.refactor.annotationRecovery || active.annotationRecovery &&
      (await read(report.receipt)).verificationContext !== verificationContext(task))
    throw new Error("Run a fresh gate for the recovered plan before accepting this milestone");
}

async function assertCatalogReceipt(current,task,report,tree) {
  if (!current.checkCatalog && !task.catalogRevision) return;
  await synchronizeCampaignPolicy(task,current,task.refactor?.id,tree,true);
  const evidence=await read(report.receipt);
  if (current.checkCatalog?.challenge!==task.catalogRevision ||
      current.checkCatalog?.bindingHash!==task.catalogBindings || evidence.status!=="PASS" || !evidence.stableInputs ||
      evidence.task!==task.id || evidence.source!==report.source || digest(JSON.stringify(evidence))!==report.receiptHash ||
      evidence.verificationContext!==verificationContext(task))
    throw new Error("Run a fresh gate under the campaign check grant before accepting this receipt");
}


export async function refactorStatus(ctx, report = false, validate, signal) {
  const { directory, current, root } = await activeRefactor(ctx.cwd);
  if (!current) return "No active refactoring. Use /deadlion refactor start <approved-plan.md>.";
  const active = await optional(reservation(directory));
  const steps = Object.values(current.steps);
  const candidates = readyMilestones(current).filter(step => step.id !== active?.id);
  const proof = candidates.length ? await campaignPreflight(current, directory, candidates, await checkpoint(directory, current), signal) :
    {eligible: [], missing: []};
  const eligible = new Set(proof.eligible.map(step => step.id));
  const lines = steps.map(step => `${step.id} ${step.title} · ${current.results[step.id] ? "VERIFIED" :
    active?.id === step.id ? active.status ?? "PAUSED" : eligible.has(step.id) ? "READY" :
      (current.milestones?.[step.id] === "READY" ? "WAITING" : current.milestones?.[step.id] ?? "WAITING")}`);
  if (proof.missing.length) lines.push("Preflight · NOT VERIFIED", ...proof.missing, "Next: " + proof.action);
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
  const final = await optional(join(directory, "final-receipt.json"));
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
    await revalidatePyright(task,evidence,{timeout:operationTimeout(task)});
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
    if (!withinAssigned(paths, scope, owners, child && ctx.agent.name, assigned))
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

function withinAssigned(paths, scope, owners, child, assigned) {
  const allowed = child === false ? scope : Object.hasOwn(owners, child) ? owners[child] : [];
  return scopeList(paths) && paths.every(path => path !== "." && allowed.some(item => contains(item, path)) &&
    (child || !assigned.some(item => contains(item, path) || contains(path, item))));
}

export function milestonePrompt(step, recoveredCandidate) {
  if (!step) return "";
  const recovery = recoveredCandidate ?
    "The controller reapplied preserved changes, not a verdict. Run deadlion_verify on these bytes, then repair any failing checks within scope. " : "";
  return `Milestone ${step.id}. Changes must stay in ${step.scope.join(", ")}. ` + recovery +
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
    select("milestone " + value, await selectManualMilestone(ctx, value, signal));
    return "Next prompt will start milestone " + value + ".";
  }
  if (operation === "run") {
    const selection = await authorizeCampaignRun(ctx, signal);
    const milestone = selection.kind === "final" ? "final" : selection.milestone;
    select("campaign " + milestone, selection);
    return "Next prompt will run the campaign from " + milestone + ".";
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
  const workspace = await campaignWorkspace(ctx.cwd);
  const { directory } = workspace;
  await withCampaignLock(directory, async () => {
    if (await optional(reservation(directory))) throw new Error("Resolve the active milestone before final verification");
    const final = await prepareFinal(ctx, workspace);
    const result = await verify(final);
    await saveCampaignFinal(final, result);
  });
  return refactorStatus(ctx, true, validate, signal);
}

export async function saveCampaignFinal(task, report) {
  const directory = task.refactorFinal;
  const current = await read(state(directory));
  const plan = await planSource(task.root, current.path);
  const tree=await snapshot(task.root);
  if (!sameFinalCampaign(current, task) || await optional(reservation(directory)) ||
      current.planHash !== plan.planHash || current.text !== plan.text || current.checkpoint !== task.finalCheckpoint ||
      digest(JSON.stringify(tree)) !== current.checkpoint ||
      report.status === "PASS" && current.checkpoint !== report.source)
    throw new Error("Plan or checkpoint changed during final verification");
  if (report.status==="PASS") {
    if(task.finalOracleReviewHash!==finalOracleReviewHash(current))
      throw new Error("Oracle reviews changed during final verification");
    await assertCatalogReceipt(current,task,report,tree);
  }
  await save(join(directory, "final-receipt.json"), report);
  current.status = report.status === "PASS" ? "COMPLETED" : "ACTIVE";
  current.finalPlanHash = plan.planHash;
  current.execution = executionSnapshot(task);
  await save(state(directory), current);
}

function sameFinalCampaign(current, task) {
  return current.root === task.root && current.id === task.missionId && current.planHash === task.finalPlanHash &&
    (task.finalRevision === undefined || task.finalRevision === current.revision) &&
    (task.finalSession === undefined || task.finalSession === current.selection?.session) &&
    ["ACTIVE", "COMPLETED"].includes(current.status);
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
  if (operation === "revise") return revisePlan(workspace, value, ctx);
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

