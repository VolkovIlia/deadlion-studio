import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { execute } from "./process.mjs";
import { digest, persist, read, save, scripts, snapshot, toolIdentity } from "./evidence.mjs";
import { verifyToolInputs } from "./gate.mjs";
import { chargeAnalysis, operationTimeout, timeLeft } from "./execution.mjs";
import { scalingSummary } from "./diagnostics.mjs";
import { design } from "./design.mjs";
import { adoptTechnicalPlan } from "./refactor-plan.mjs";
import { advanceMission, continueAfterFailure, startMission } from "./mission.mjs";
import { completeMilestone } from "./refactor.mjs";
import { recoveryDecision } from "./recovery.mjs";
import { prepareImportCheck } from "./import-evidence.mjs";
import { cancelOperation, collectOperation, currentOperation, operationStatus, startOperation } from "./operations.mjs";
import { attachFunctionalReceipt, revalidateBorrowedChecks } from "./functional-receipts.mjs";
import { outcome } from "./task-input.mjs";

export const hashTree = async (task, options) => digest(JSON.stringify(await snapshot(task.cwd, options)));

export async function reusableReceipt(task, report, signal) {
  if (!report || (task.refactor && report.status === "PASS") || task.policy.semgrepConfig || signal?.aborted) return false;
  try {
    const evidence = await read(report.receipt);
    if (report.receiptHash !== digest(JSON.stringify(evidence)) || evidence.task !== task.id ||
        evidence.baselineHash !== task.baselineHash || evidence.status !== report.status ||
        JSON.stringify(evidence.policy) !== JSON.stringify(task.policy) ||
        evidence.source !== report.source || report.source !== await hashTree(task, { signal })) return false;
    const options = { signal };
    const tools = await verifyToolInputs(task, options);
    await revalidateBorrowedChecks(task, evidence, options, verifyToolInputs);
    return !signal?.aborted && evidence.toolIdentity === toolIdentity(tools);
  } catch {
    return false;
  }
}

export async function validateOperationReceipt(task, report, signal) {
  const evidence = await read(report.receipt);
  const tools = await verifyToolInputs(task, { signal });
  if (report.receiptHash !== digest(JSON.stringify(evidence))) throw new Error("Operation receipt changed");
  if (report.purpose) {
    if (task.baselineReceipt !== report.receipt || report.toolIdentity !== toolIdentity(tools) ||
        !["VERIFIED", "PERFORMANCE REGRESSION"].includes(report.status))
      throw new Error("Original baseline evidence is no longer applicable");
    return;
  }
  if (evidence.task !== task.id || evidence.baselineHash !== task.baselineHash ||
      evidence.status !== report.status || evidence.toolIdentity !== toolIdentity(tools) ||
      JSON.stringify(evidence.policy) !== JSON.stringify(task.policy) ||
      evidence.source !== await hashTree(task, { signal }))
    throw new Error("Verification receipt no longer matches the current task");
  await revalidateBorrowedChecks(task, evidence, { signal }, verifyToolInputs);
}

// A contract adopted after edits cannot be measured on the current checkout, so
// the approved revision is reconstructed instead of relaxing the guard.
export async function measureOriginalBaseline(task, signal) {
  const original = await read(join(task.directory, "baseline.json"));
  const scratch = join(task.directory, "scratch");
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  const workspace = await mkdtemp(join(scratch, "original-"));
  const directory = join(workspace, "tree");
  const archive = join(workspace, "source.tar");
  await mkdir(directory);
  try {
    if (!original.base) throw new Error("the original revision is not committed");
    const packed = await execute(["git", "archive", "--format=tar", "-o", archive, original.base],
      { cwd: task.root, signal, timeout: Math.min(20000, timeLeft(task)) });
    if (packed.code) throw new Error("the original revision is unavailable");
    const unpacked = await execute(["tar", "-xf", archive, "-C", directory], { signal, timeout: Math.min(20000, timeLeft(task)) });
    if (unpacked.code) throw new Error("the original revision could not be reconstructed");
    const tree = await snapshot(directory, { signal });
    const matches = Object.keys(original.files).length === Object.keys(tree.files).length &&
      Object.entries(original.files).every(([path, [, fingerprint]]) =>
        JSON.stringify(tree.files[path]?.[1]) === JSON.stringify(fingerprint));
    if (!matches) throw new Error("the original revision does not reproduce the approved baseline");
    const started = Date.now();
    let result;
    try {
      result = await execute([join(scripts, "dl-perf-gate"), task.approved, "--isolated",
        "--candidate-dir", directory],
      { cwd: task.root, signal, scratchRoot: scratch, timeout: Math.min(operationTimeout(task), timeLeft(task, started)) });
    } finally {
      chargeAnalysis(task, started);
      await persist(task);
    }
    const data = JSON.parse(result.stdout);
    const tools = await verifyToolInputs(task, { signal });
    const receipt = join(task.directory, "initial-measurement.json");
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
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

export async function measureBaseline(task, signal) {
  const original = await read(join(task.directory, "baseline.json"));
  await verifyToolInputs(task, { signal });
  const current = await snapshot(task.cwd);
  if (digest(JSON.stringify(original.files)) !== digest(JSON.stringify(current.files)))
    return measureOriginalBaseline(task, signal);
  const started = Date.now();
  let result;
  try {
    result = await execute([join(scripts, "dl-perf-gate"), task.approved, "--isolated",
      "--candidate-dir", task.candidate], { cwd: task.root, signal, scratchRoot: join(task.directory, "scratch"),
        timeout: Math.min(operationTimeout(task), timeLeft(task, started)) });
  } finally {
    chargeAnalysis(task, started);
    await persist(task);
  }
  const data = JSON.parse(result.stdout);
  if (digest(JSON.stringify(current)) !== await hashTree(task)) throw new Error("workspace changed during baseline measurement");
  const tools = await verifyToolInputs(task, { signal });
  const receipt = join(task.directory, "initial-measurement.json");
  await save(receipt, data);
  if (!["VERIFIED", "PERFORMANCE REGRESSION"].includes(data.status)) throw new Error("baseline: " + data.status);
  task.baselineReceipt = receipt;
  task.designIssue = await design(task);
  await persist(task);
  return { status: data.status, receipt, receiptHash: digest(JSON.stringify(data)), toolIdentity: toolIdentity(tools),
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
  if (args.action !== "operation" && currentOperation(task))
    throw new Error("Collect or cancel the existing verification operation first");
  switch (args.action) {
    case "operation": return operation(controller, task, ctx, args, missionSignal);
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
  task.lastOperation = { status: "NOT VERIFIED", state: "INTERRUPTED",
    kind: task.baselineReceipt ? "verification" : "baseline", task: task.id, at: Date.now(), reason };
  await persist(task);
  return result({ status: "NOT VERIFIED", operation: task.lastOperation,
    guidance: "Local tool call interrupted. Keep the mission; resume using the approved long-operation route." });
}

async function operation(controller, task, ctx, args, missionSignal) {
  const op = args.op ?? "status";
  if (op === "start") return result({ status: "NOT VERIFIED", operation:
    await startOperation(task, signal => controller.fullCheck(task, signal, ctx, true), missionSignal) });
  if (!args.id) throw new Error("Provide the operation identity");
  if (op === "status") return result(await operationStatus(task, args.id));
  if (op === "cancel") {
    const cancelled = await cancelOperation(task, args.id);
    task.state = "INCOMPLETE";
    task.last = { status: "NOT VERIFIED", reason: "Verification operation cancelled" };
    await persist(task);
    return result({ status: "NOT VERIFIED", cancelled });
  }
  if (op !== "collect") throw new Error("Unknown operation action");
  const report = await collectOperation(task, args.id, (owner, evidence) => validateOperationReceipt(owner, evidence, missionSignal));
  if (report.status === "PASS" && task.refactor && task.autonomous)
    return result({ ...report, next: await advanceVerified(controller, task, ctx, report, missionSignal) });
  return result(report);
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
