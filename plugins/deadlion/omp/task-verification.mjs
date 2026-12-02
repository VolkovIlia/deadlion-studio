import { access, mkdtemp } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { withScratch } from "./scratch.mjs";
import { join, relative, resolve } from "node:path";
import { execute } from "./process.mjs";
import { digest, persist, read, save, scripts, snapshot, toolIdentity, verificationContext } from "./evidence.mjs";
import { commandEvidence, verifyToolInputs } from "./gate.mjs";
import { chargeAnalysis, operationTimeout, timeLeft } from "./execution.mjs";
import { scalingSummary } from "./diagnostics.mjs";
import { design } from "./design.mjs";
import { adoptTechnicalPlan } from "./refactor-plan.mjs";
import { advanceMission, continueAfterFailure, startMission } from "./mission.mjs";
import { completeMilestone } from "./refactor.mjs";
import { recoveryDecision } from "./recovery.mjs";
import { prepareImportCheck } from "./import-evidence.mjs";
import { activeOperation, cancelOperation, collectOperation, operationStatus, startOperation } from "./operations.mjs";
import { attachFunctionalReceipt, revalidateBorrowedChecks } from "./functional-receipts.mjs";
import { revalidateContractReuse } from "./contract-reuse.mjs";
import { outcome } from "./task-input.mjs";

export const hashTree = async (task, options) => digest(JSON.stringify(await snapshot(task.cwd, options)));

// The short stop hook must not deliberately start a many-sample experiment.
// Inspect only approved declarations, not the mutable candidate contract.
export function longContractDeclaration(contract) {
  return Boolean(contract?.scaling || Object.keys(contract?.relative_budget??{}).length ||
    Object.keys(contract?.budget??{}).some(key=>key.startsWith("latency_")||key==="min_requests_per_second"));
}

export async function requiresLongOperation(task, signal) {
  if (task.route?.readOnly && !task.baselineCapture && !task.refactorFinal) return false;
  const local=AbortSignal.timeout(2500);
  const scope=signal?AbortSignal.any([signal,local]):local;
  try {
    if (task.approved && longContractDeclaration(await read(task.approved))) return true;
    if (!task.base) return false;
    const baseline=await read(join(task.directory,"baseline.json"));
    const paths=Object.keys(baseline.files).filter(path=>/^\.performance\/.+\/contract\.json$/.test(path));
    if(paths.length>16)return true;
    for (const path of paths) {
      const result=await execute(["git","show",task.base+":"+path],
        {cwd:task.root,signal:scope,timeout:1500});
      if(result.code)return true;
      if(longContractDeclaration(JSON.parse(result.stdout)))return true;
    }
  } catch {
    // When the declaration cannot be inspected safely, leave its evaluator
    // to the long path instead of risking another short-hook interruption.
    return Boolean(task.approved||task.base);
  }
  return false;
}

async function baselineMeasurementPath(task) {
  const first = join(task.directory, "initial-measurement.json");
  try { await access(first); }
  catch (error) { if (error.code === "ENOENT") return first; throw error; }
  return join(task.directory, "initial-measurement-" + randomUUID() + ".json");
}

export async function reusableReceipt(task, report, signal, allowIncomplete = false) {
  if (!report || (!allowIncomplete && task.policy.semgrepConfig) || signal?.aborted) return false;
  if (!allowIncomplete && report.failures?.some(f => /timeout|time slice|cancelled|budget exhausted/i.test(f.reason ?? ""))) return false;
  try {
    const evidence = await read(report.receipt);
    if (evidence.task !== task.id || evidence.baselineHash !== task.baselineHash ||
        evidence.status !== report.status || JSON.stringify(evidence.policy) !== JSON.stringify(task.policy) ||
        report.receiptHash !== digest(JSON.stringify(evidence)) ||
        evidence.source !== report.source || evidence.verificationContext !== verificationContext(task) ||
        report.source !== await hashTree(task, { signal })) return false;
    const options = { signal };
    const tools = await verifyToolInputs(task, options);
    await revalidateBorrowedChecks(task, evidence, options, verifyToolInputs);
    if (evidence.checks.some(check => check.reusedEvidence))
      await revalidateContractReuse(task,evidence,await snapshot(task.cwd,options),tools,options);
    return !signal?.aborted && evidence.verificationContext === verificationContext(task) &&
      evidence.toolIdentity === toolIdentity(tools) && evidence.runtime === tools.omp;
  } catch {
    return false;
  }
}

// A contract adopted after edits cannot be measured on the current checkout, so
// the approved revision is reconstructed instead of relaxing the guard.
export async function measureOriginalBaseline(task, signal) {
  const original = await read(join(task.directory, "baseline.json"));
  const tools = await verifyToolInputs(task, { signal });
  const source = await hashTree(task, { signal });
  return withScratch(scratch => measureArchivedBaseline(task, original, scratch, signal, tools, source));
}

async function measureArchivedBaseline(task, original, scratch, signal, tools, source) {
  const directory = await mkdtemp(join(scratch.directory, "checkout-"));
  const archive = join(scratch.directory, "original.tar");
  const opts = { signal, scratch, env: { ...process.env, TMPDIR: scratch.directory } };
  try {
    if (!original.base) throw new Error("the original revision is not committed");
    const packed = await execute(["git", "archive", "--format=tar", "-o", archive, original.base],
      { ...opts, cwd: task.root, timeout: Math.min(operationTimeout(task), timeLeft(task)) });
    if (packed.code) throw new Error("the original revision is unavailable: " + packed.stderr.slice(-1000));
    const unpacked = await execute(["tar", "-xf", archive, "-C", directory],
      { ...opts, timeout: Math.min(operationTimeout(task), timeLeft(task)) });
    if (unpacked.code) throw new Error("the original revision could not be reconstructed: " + unpacked.stderr.slice(-1000));
    const tree = await snapshot(directory, { signal });
    const matches = Object.keys(original.files).length === Object.keys(tree.files).length &&
      Object.entries(original.files).every(([path, [, fingerprint]]) =>
        JSON.stringify(tree.files[path]?.[1]) === JSON.stringify(fingerprint));
    if (!matches) throw new Error("the original revision does not reproduce the approved baseline");
    const started = Date.now();
    let result;
    try {
      const rel = relative(task.root, task.candidate);
      if (rel === ".." || rel.startsWith("../") || resolve(task.root, rel) !== task.candidate)
        throw new Error("Candidate directory outside original checkout");
      result = await execute([join(scripts, "dl-perf-gate"), task.approved, "--isolated",
        "--candidate-dir", resolve(directory, rel)],
      { ...opts, cwd: task.root, timeout: Math.min(operationTimeout(task), timeLeft(task, started)) });
    } finally {
      chargeAnalysis(task, started);
      await persist(task);
    }
    const evidence = commandEvidence("baseline", result, true);
    if (evidence.status !== "PASS" && evidence.data?.status !== "PERFORMANCE REGRESSION")
      throw new Error(evidence.reason || "baseline: " + evidence.status);
    const data = evidence.data;
    if (signal?.aborted || await hashTree(task, {signal}) !== source ||
        toolIdentity(await verifyToolInputs(task, {signal})) !== toolIdentity(tools))
      throw new Error("Verification inputs changed during original baseline measurement");
    const receipt = await baselineMeasurementPath(task);
    await save(receipt, data);
    if (!["VERIFIED", "PERFORMANCE REGRESSION"].includes(data.status))
      throw new Error("baseline: " + data.status);
    task.baselineReceipt = receipt;
    task.designIssue = await design(task);
    await persist(task);
    return { status: data.status, receipt, receiptHash: digest(JSON.stringify(data)), toolIdentity: toolIdentity(tools),
      purpose: "original-revision baseline", scaling: scalingSummary(data) };
  } catch (error) {
    if (signal?.aborted) throw error;
    task.designIssue = "Comparative baseline unavailable at the original revision; " +
      "an absolute approved workload can verify current behavior only.";
    task.comparativeIssue = error.message;
    await persist(task);
    return { status: "NOT VERIFIED", purpose: "original-revision baseline", reason: error.message };
  }
}

export async function measureBaseline(task, signal) {
  const original = await read(join(task.directory, "baseline.json"));
  const initialTools = await verifyToolInputs(task, { signal });
  const current = await snapshot(task.cwd, { signal });
  if (digest(JSON.stringify(original.files)) !== digest(JSON.stringify(current.files)))
    return measureOriginalBaseline(task, signal);
  const started = Date.now();
  let result;
  try {
    result = await execute([join(scripts, "dl-perf-gate"), task.approved, "--isolated",
      "--candidate-dir", task.candidate], { cwd: task.root, signal, timeout: Math.min(operationTimeout(task), timeLeft(task, started)) });
  } finally {
    chargeAnalysis(task, started);
    await persist(task);
  }
  const evidence = commandEvidence("baseline", result, true);
  if (evidence.status !== "PASS" && evidence.data?.status !== "PERFORMANCE REGRESSION")
    throw new Error(evidence.reason || "baseline: " + evidence.status);
  const data = evidence.data;
  if (digest(JSON.stringify(current)) !== await hashTree(task)) throw new Error("workspace changed during baseline measurement");
  if (signal?.aborted || toolIdentity(await verifyToolInputs(task, { signal })) !== toolIdentity(initialTools))
    throw new Error("Verification inputs changed during baseline measurement");
  const receipt = await baselineMeasurementPath(task);
  await save(receipt, data);
  if (!["VERIFIED", "PERFORMANCE REGRESSION"].includes(data.status)) throw new Error("baseline: " + data.status);
  task.baselineReceipt = receipt;
  task.designIssue = await design(task);
  await persist(task);
  return { status: data.status, receipt, receiptHash: digest(JSON.stringify(data)), toolIdentity: toolIdentity(initialTools),
    purpose: "baseline", scaling: scalingSummary(data) };
}

export function registerVerifier(pi, controller) {
  if (!pi.registerTool || !pi.zod) return;
  const running = new WeakSet();
  pi.registerTool({
    name: "deadlion_verify", label: "Deadlion verification",
    description: "Run engineering checks. import_receipt attaches scoped test evidence from another run in the same checkout and verifies the active task. Start a campaign with action campaign and a project-relative Markdown plan path (path, or plan as an alias). verify advances a passing milestone, defer selects independent work, replan adds prerequisites, characterize_imports prepares a native import test check, and operation starts, polls, collects or cancels an approved long measurement (op, id).",
    parameters: pi.zod.object({ action: pi.zod.enum(["verify", "import_receipt", "campaign", "replan", "defer", "characterize_imports", "operation"]).optional(),
      op: pi.zod.enum(["start", "status", "collect", "cancel"]).optional(), id: pi.zod.string().optional(),
      plan: pi.zod.string().optional(), reason: pi.zod.string().optional(), path: pi.zod.string().optional(),
      ratchet: pi.zod.string().optional(), receipt: pi.zod.string().optional() }),
    async execute(_id, args, signal, _update, ctx) {
      if (ctx.agent.kind === "sub") throw new Error("The main session owns verification.");
      const task = await controller.taskFor(ctx);
      if (!task) throw new Error("There is no available Deadlion baseline. Continue with native OMP tools.");
      if (activeOperation(task) && args?.action !== "operation")
        throw new Error("Collect or cancel the pending verification operation first");
      if (running.has(task)) throw new Error("An engineering check is already running for this task.");
      running.add(task);
      const missionSignal = controller.signal(ctx);
      try { return await runVerifier(controller, task, ctx, args ?? {}, signal, missionSignal); }
      finally { running.delete(task); }
    },
  });
}

async function runVerifier(controller, task, ctx, args, signal, missionSignal) {
  signal = controller.signal(ctx, signal);
  switch (args.action) {
    case "operation": return operation(controller, task, ctx, args, signal, missionSignal);
    case "campaign": return result({ next: await startMission(controller, task, ctx, campaignPlanPath(args), signal) });
    case "replan": return replan(controller, task, ctx, args, signal);
    case "defer": return defer(controller, task, ctx, signal);
    case "characterize_imports": {
      const check = prepareImportCheck(task, args);
      await persist(task);
      return result(check);
    }
    default: {
      if (args.action === "import_receipt") attachFunctionalReceipt(task, args.receipt);
      let report;
      try {
        report = await controller.fullCheck(task, signal, ctx);
      } catch (error) {
        if (!signal?.aborted || missionSignal?.aborted) throw error;
        return pending(task, error.message);
      }
      if ((signal?.aborted || report.status === "CANCELLED") && !missionSignal?.aborted)
        return pending(task, "Local tool call cancelled");
      const { status, receipt, scaling, failures, receiptNotes } = report;
      let next;
      if (status === "PASS" && task.refactor && task.autonomous) {
        next = await advanceVerified(controller, task, ctx, report, signal);
      }
      const guidance = failures?.length ? "Resolve these checks and verify again, or continue independent work. " +
        "Use import_receipt for a passing scoped run in this checkout. Use characterize_imports for import test grouping." : undefined;
      return result({ status, receipt, scaling, guidance, failures: failures?.slice(0, 5), receiptNotes, next });
    }
  }
}

// A local tool-call interruption keeps the mission: the approved long-operation
// route resumes it instead of reporting a verified or a lost result.
async function pending(task, reason) {
  task.longGate = true;
  task.lastOperation = { status: "NOT VERIFIED", state: "INTERRUPTED",
    kind: task.baselineReceipt ? "verification" : "baseline", task: task.id, at: Date.now(), reason };
  await persist(task);
  return result({ status: "NOT VERIFIED", operation: task.lastOperation,
    guidance: "Local tool call interrupted. Keep the mission; resume using the approved long-operation route." });
}

async function operation(controller, task, ctx, args, signal, missionSignal) {
  const op = args.op ?? "status";
  if (op === "start") {
    const record = await startOperation(task, inner => controller.fullCheck(task, inner, ctx, true), missionSignal,
      task.approved && !task.baselineReceipt ? "baseline" : "verification");
    return result({ status: "NOT VERIFIED", operation: record });
  }
  if (!args.id) throw new Error("Provide the operation identity");
  if (op === "status") return result(await operationStatus(task, args.id));
  if (op === "cancel") {
    const cancelled = await cancelOperation(task, args.id);
    controller.verified.delete(task.id);
    if (cancelled.kind === "baseline") delete task.baselineReceipt;
    delete task.fullGate;
    task.state = "INCOMPLETE";
    task.last = {status:"NOT VERIFIED", reason:"Verification operation cancelled"};
    await persist(task);
    return result({status:"NOT VERIFIED", cancelled});
  }
  if (op !== "collect") throw new Error("Unknown operation action");
  const report = await collectVerificationOperation(controller, task, args.id, signal);
  const next = report.status === "PASS" && task.refactor && task.autonomous ?
    await advanceVerified(controller, task, ctx, report, signal) : undefined;
  return result({ ...report, next });
}

export async function collectVerificationOperation(controller, task, id, signal, waitMs) {
  const owned = activeOperation(task)?.id === id;
  try {
    return await collectOperation(task, id, async (value, inner) => {
      if (value.purpose && task.baselineReceipt === value.receipt)
        return !inner?.aborted && value.receiptHash === digest(JSON.stringify(await read(value.receipt))) &&
          value.toolIdentity === toolIdentity(await verifyToolInputs(task, { signal: inner }));
      return reusableReceipt(task, value, inner, true);
    }, signal, waitMs);
  } catch (error) {
    if (owned && !activeOperation(task)) {
      controller.verified.delete(task.id);
      delete task.fullGate;
      if (task.lastOperation?.kind === "baseline") delete task.baselineReceipt;
      await persist(task);
    }
    throw error;
  }
}

export function campaignPlanPath(args) {
  return args.path ?? args.plan;
}

async function replan(controller, task, ctx, args, signal) {
  if (!task?.autonomous || !task.refactor || !args.plan || !args.reason)
    throw new Error("An active campaign milestone, plan and rationale are required for replanning");
  if (task.last?.receipt && task.last?.failures?.length && task.recovery?.lastDecision?.receipt !== task.last.receipt)
    recoveryDecision(task, task.last, { dispatch: false });
  await adoptTechnicalPlan(task, args.plan, args.reason, ctx);
  task.stageDeferred = true;
  await persist(task);
  const next = await advanceMission(controller, task, ctx, "Accepted technical plan revision", signal);
  return result({ next: next ?? "Recorded technical revision. Inspect campaign status." });
}

function result(data) {
  return { content: [{ type: "text", text: JSON.stringify(data) }], details: { receipt: data.receipt } };
}

async function advanceVerified(controller, task, ctx, report, signal) {
  await completeMilestone(task, report);
  await persist(task);
  const next = await advanceMission(controller, task, ctx, "Verified milestone " + task.refactor.id, signal);
  if (next) return next;
  return openRequirements(task, ctx);
}

async function defer(controller, task, ctx, signal) {
  if (!task.last?.failures?.length || !task.autonomous || !task.refactor)
    throw new Error("An autonomous milestone and a recorded failed check are required.");
  const next = await continueAfterFailure(controller, task, ctx, task.last.failures[0].reason, signal);
  if (!next && task.stageDeferred) return result({ next: await openRequirements(task, ctx) });
  return result({ next: next ?? task.blocker ?? "Dependent work remains open. Inspect the campaign DAG." });
}

async function openRequirements(task, ctx) {
  task.state = "INCOMPLETE";
  task.blocker = "Dependent requirements remain open and no independent milestone is ready.";
  await outcome(task, ctx);
  return task.blocker;
}
