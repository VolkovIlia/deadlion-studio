import { reviewFinalOracle } from "./final-oracle-review.mjs";
import { authorizeCampaignRun } from "./campaign-replay.mjs";
import { access, mkdtemp } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { withScratch } from "./scratch.mjs";
import { join, relative, resolve } from "node:path";
import { execute } from "./process.mjs";
import { digest, persist, read, save, scripts, snapshot, toolIdentity, verificationContext } from "./evidence.mjs";
import { commandEvidence, inputPauseReceipt, validateInputPause, verifyToolInputs } from "./gate.mjs";
import { chargeAnalysis, exhausted, operationTimeout, timeLeft } from "./execution.mjs";
import { scalingSummary } from "./diagnostics.mjs";
import { design } from "./design.mjs";
import { adoptTechnicalPlan, liveAttempt, planSource, revisePlan } from "./refactor-plan.mjs";
import { advanceMission, continueAfterFailure, startMission } from "./mission.mjs";
import { bindInvariant, unbindWithdrawnGrant } from "./campaign-automation.mjs";
import {retryDeferredMilestone} from "./campaign-replay.mjs";
import { campaignWorkspace, optional, reservation, state } from "./refactor-state.mjs";
import { reconcileCheckpoint } from "./refactor-candidates.mjs";
import {setupAction,reviewChecks,reviewTools,refreshPreflight} from "./agent-workflow.mjs";
import { completeMilestone, milestonePrompt, prepareMilestoneSchedule } from "./refactor.mjs";
import { campaignPytestCheck } from "./pytest-campaign.mjs";
import { implementationInstruction, recoveryDecision } from "./recovery.mjs";
import { prepareImportCheck } from "./import-evidence.mjs";
import { activeOperation, cancelOperation, collectOperation, foreignOperation, operationStatus, restoreCompletedOperation, startOperation, waitForOperation } from "./operations.mjs";
import { attachFunctionalReceipt, revalidateBorrowedChecks } from "./functional-receipts.mjs";
import { revalidatePyright } from "./qualified-pyright.mjs";
import { revalidateContractReuse } from "./contract-reuse.mjs";
import { operatorWait, pauseForOperator } from "./approval-wait.mjs";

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
    await revalidatePyright(task,evidence,options);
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
  return baselineOutcome(task, signal, "original-revision baseline", originalBaseline);
}

async function baselineOutcome(task, signal, purpose, run) {
  try { return await run(task, signal); }
  catch (error) { return { ...await inputPauseReceipt(task, error, signal), purpose }; }
}

async function originalBaseline(task, signal) {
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
    if (signal?.aborted || error.requalification || error.restartRequired) throw error;
    task.designIssue = "Comparative baseline unavailable at the original revision; " +
      "an absolute approved workload can verify current behavior only.";
    task.comparativeIssue = error.message;
    await persist(task);
    return { status: "NOT VERIFIED", purpose: "original-revision baseline", reason: error.message };
  }
}

export async function measureBaseline(task, signal) {
  return baselineOutcome(task, signal, "baseline", currentBaseline);
}

async function currentBaseline(task, signal) {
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
    approval: "exec",
    loadMode: "essential", // Waiting campaigns allow the native tool, not a shell/eval wrapper.
    description: "Use only when the user requests Deadlion verification or a Deadlion campaign. For ordinary OMP work use native tools. Verify the current bytes. campaign registers a scoped plan in the owning session; bind_invariant attaches an exact authorized pytest node; verify_invariant checks a registered final node on the current checkpoint. review_final_oracle reviews a test migration (milestone is the original stage, id is its accepted successor, path is the module, components maps exact retired test nodes to arrays of replacement nodes). resume_campaign resumes the selected campaign; retry requests a bounded fresh attempt on a deferred milestone. setup inspects suites; new adopts an already approved setup before implementation. approve_setup, approve_checks and requalify use OMP tool approval and the precise proposal returned by the verifier. Never ask the user to type management commands. For long checks call operation with op=start. A final autonomous OMP job delivers its collected verdict; otherwise collect using the returned ID. Continue development on a negative verdict: investigate the reported failures, repair code or supply missing independent evidence, then verify again. Use op=cancel to stop a check.",
    parameters: pi.zod.object({ action: pi.zod.enum(["prepare","setup","approve_setup","new","approve_checks","requalify","retry","verify", "import_receipt", "campaign", "resume_campaign", "replan", "defer", "plan_checks", "bind_invariant", "verify_invariant", "review_final_oracle", "characterize_imports", "operation", "reconcile"]).optional(),
      op: pi.zod.enum(["start", "status", "collect", "cancel"]).optional(), id: pi.zod.string().optional(),
      plan: pi.zod.string().optional(), reason: pi.zod.string().optional(), path: pi.zod.string().optional(),
      milestone: pi.zod.string().optional(), obligation: pi.zod.string().optional(), node: pi.zod.string().optional(),
      components: pi.zod.string().optional(),
      approval: pi.zod.string().optional(), ratchet: pi.zod.string().optional(), receipt: pi.zod.string().optional() }),
    async execute(_id, args, signal, _update, ctx) {
      if (ctx.agent.kind === "sub") throw new Error("The main session owns verification.");
      if (args?.action === "prepare")
        return result({status:"NOT VERIFIED",next:await controller.collectStartup(ctx,signal)});
      if (controller.preparing?.(ctx)) throw new Error("Collect the owning request preparation before verification");
      if (["setup","approve_setup"].includes(args?.action)) {
        const current = await controller.taskFor(ctx, "", false, !!controller.toolDriven).catch(() => undefined);
        return result(await setupAction(ctx, args, signal, current));
      }
      if (["approve_checks","plan_checks"].includes(args?.action)) return result(await reviewedChecks(controller,ctx,args,signal));
      const verify = !signal?.aborted && (!args?.action || ["verify", "import_receipt"].includes(args.action) ||
        args.action === "operation" && args.op === "start");
      const native = controller.toolDriven;
      let task = await controller.taskFor(ctx, "", false, !!native, verify);
      if (native) {
        const key = controller.session(ctx);
        const view = controller.campaigns.get(key);
        if (args?.action === "resume_campaign" && !task && (!view || view.decision.action === "/deadlion refactor run")) {
          const scope = controller.signal(ctx, signal);
          const selected = await authorizeCampaignRun(ctx, scope, view?.decision);
          const next = await advanceMission(controller, selected, ctx, "Resumed the existing campaign", scope);
          return result({status:"NOT VERIFIED", next});
        }
        if (!task && !view && ["campaign", "new"].includes(args?.action)) {
          task = await controller.createTask(ctx, "Deadlion " + args.action, undefined, false, signal);
          controller.tasks.set(key, task);
        }
        if (task && !controller.active.has(key) && !operatorWait(task))
          await controller.prepareTask(task, ctx);
      }
      if(args?.action==="requalify"){
        if(!task || running.has(task))return result({status:"NOT VERIFIED",reason:"No idle task for verifier review"});
        running.add(task);
        try {return result(await reviewTools(controller,ctx,task,args,signal));}
        finally {running.delete(task);}
      }
      if (task?.preflightBlocker && ["new","campaign","bind_invariant"].includes(args?.action) && !running.has(task)) {
        const old=task;running.add(old);
        try {task=await refreshPreflight(controller,ctx,old,args.action==="campaign" ? campaignPlanPath(args) : args.plan,signal);}
        finally {running.delete(old);}
      }
      if(args?.action==="new")return result({status:"NOT VERIFIED",task:task?.id,
        next:task?.preflightBlocker || (task?.refactor || task?.refactorFinal || controller.campaigns.has(controller.session(ctx)) ?
          "Continue the owning campaign. A new request cannot discard its evidence." : native ?
          "For a standalone task, make the intended change and use verify. For a campaign, call action=campaign with its plan." :
          "Continue with action=campaign and the project-relative plan.")});
      if(args?.action==="retry")return result(await retryStage(controller,ctx,task,args,signal));
      if(args?.action==="bind_invariant")return result(await bindTestNode(controller,ctx,task,args,signal,running));
      // Plan and checkout recovery never needs a bound task: a waiting campaign
      // must reach the native action instead of the status banner.
      if (!task && ["replan","reconcile"].includes(args?.action))
        return runVerifier(controller, null, ctx, args, signal, controller.signal(ctx));
      if (!task) {
        const view = controller.campaigns?.get(controller.session(ctx));
        if (view?.decision.action === "/deadlion refactor run") {
          if (args?.action !== "resume_campaign")
            return result({state:"WAITING", status:"NOT VERIFIED", mission:view.decision.campaign,
              reason:view.decision.reason, next:"Use deadlion_verify with action=resume_campaign."});
          const scope = controller.signal(ctx, signal);
          const selected = await authorizeCampaignRun(ctx, scope, view.decision);
          const next = await advanceMission(controller, selected, ctx, "Resumed the existing campaign", scope);
          return result({status:"NOT VERIFIED", next});
        }
        if (view) return result({state:"WAITING",status:"NOT VERIFIED",mission:view.decision.campaign,reason:view.text,next:view.decision.action});
        throw new Error("There is no available Deadlion baseline. Continue with native OMP tools.");
      }
      if (args?.action === "resume_campaign") {
        if (native && (task.refactor || task.refactorFinal)) {
          const prior = task.last;
          const operation = activeOperation(task);
          const guidance = operation ? "Collect the existing operation by ID." : task.refactor ?
            milestonePrompt(task.refactor.step, task.recoveredCandidate) :
            "Review the previous findings before starting another full check.";
          return result({status:"NOT VERIFIED", receipt:prior?.receipt, failures:prior?.failures?.slice(0, 8),
            operation, next:"The campaign is already selected. " + guidance});
        }
        return result({status:"NOT VERIFIED", next:task.refactor || task.refactorFinal ?
          "The campaign is already selected. Continue with deadlion_verify." : "There is no selected campaign to resume."});
      }
      const wait = operatorWait(task);
      if (wait) return result(wait);
      if (task.preflightBlocker && args?.action !== "campaign")
        return result({state:"WAITING", status:"NOT VERIFIED", reason:task.preflightBlocker});
      if (activeOperation(task) && args?.action !== "operation")
        return result({status:"NOT VERIFIED", operation:task.lastOperation,
          next:"Use action=operation with op=collect or op=cancel before running another Deadlion check."});
      if (running.has(task)) throw new Error("An engineering check is already running for this task.");
      running.add(task);
      const missionSignal = controller.signal(ctx);
      try { return await runVerifier(controller, task, ctx, args ?? {}, signal, missionSignal); }
      finally { running.delete(task); }
    },
  });
}

async function reviewedChecks(controller,ctx,args,signal){
  const review=await reviewChecks(ctx,args,signal);
  if(review.status==="DELEGATED" && ctx.sessionManager?.getSessionId?.())review.next=await advanceMission(controller,
    {campaign:review.campaign,directory:review.directory},ctx,"Delegated scoped verification",signal);
  return review;
}

async function retryStage(controller,ctx,task,args,signal){
  const ref=task?.refactor??controller.campaigns.get(controller.session(ctx))?.reference;
  const queued=await retryDeferredMilestone(ctx,ref,args,signal);
  return {status:"NOT VERIFIED",next:await advanceMission(controller,queued,ctx,"Queued fresh attempt "+queued.milestone,signal)};
}

async function bindTestNode(controller,ctx,task,args,signal,running){
  const key=controller.session(ctx);
  let view=controller.campaigns.get(key);
  if(task?.refactorFinal){
    if(activeOperation(task) || operatorWait(task) || running.has(task))
      throw new Error("Finish the pending verification before binding a final invariant");
    await verifyToolInputs(task,{signal},{coreOnly:true});
    const bound=await bindInvariant(ctx,{campaign:task.missionId,directory:task.refactorFinal,
      finalCheckpoint:task.finalCheckpoint,finalRevision:task.finalRevision},args,signal);
    return result({status:"NOT VERIFIED",binding:"REGISTERED",...bound,
      next:"Call verify_invariant with the same milestone, path and obligation for an addressable check, or run final verification."});
  }
  if(!task?.refactor && !view && task && args.plan && !operatorWait(task) && !busyTask(task,running)){
    running.add(task);
    let next;
    try {next=await startMission(controller,task,ctx,args.plan,controller.signal(ctx,signal));}
    finally { running.delete(task); }
    view=controller.campaigns.get(key);
    if(!view?.reference){
      task=await controller.taskFor(ctx,"",false,true);
      if(task?.refactor?.id!==args.milestone)return {status:"NOT VERIFIED",next};
    }
  }
  if(!task?.refactor && !view?.reference)return {status:"NOT VERIFIED",next:"Start the local plan with action=campaign, or supply plan with bind_invariant in this session."};
  if(busyTask(task,running) || operatorWait(task) || view && view.decision.kind!=="waiting")
    throw new Error("Cannot change an invariant binding while verification or checkout recovery is pending");
  const bound=await bindInvariant(ctx,task?.refactor??view.reference,args,signal);
  const next=bound.active ? "Run deadlion_verify on the same milestone." :
    await advanceMission(controller,bound,ctx,"Bound named invariant "+bound.check,signal);
  return {status:"NOT VERIFIED",binding:"REGISTERED",...bound,next};
}

const busyTask=(task,running)=>activeOperation(task) || task?.lastOperation && !task.lastOperation.collected || task && running.has(task);

// The controller may retain a task object whose catalog grant was replaced on
// disk. Normalize that object before any policy comparison or fullCheck.
export async function unbindCachedGrant(task) {
  if (!task?.refactor || !task.catalogRevision) return false;
  const current = await optional(state(task.refactor.directory));
  if (!current?.checkCatalog || current.checkCatalog.challenge !== task.catalogRevision)
    return unbindWithdrawnGrant(task, current ?? {});
  return false;
}

async function finalDevelopment(task, report) {
  if (!task.autonomous || !task.refactorFinal || report.status === "PASS") return;
  const {cause, reason} = recoveryDecision(task, report, {dispatch:false});
  task.state = "RECOVERING";
  await persist(task);
  return {
    recovery:{phase:"DEVELOPMENT", cause, reason},
    next:"Continue the campaign now. Use the receipt and failed checks to reproduce the issue. For a code fix, append a scoped follow-up milestone to the existing plan and call deadlion_verify action=replan with a reason before editing production files. Implement and verify the follow-up, then rerun the full gate. If evidence is missing, establish it against the current checkpoint instead. Preserve every approved check and the original baseline. Keep the native Goal active until verification succeeds or a concrete external blocker requires user input.",
  };
}

async function runVerifier(controller, task, ctx, args, signal, missionSignal) {
  signal = controller.signal(ctx, signal);
  switch (args.action) {
    case "operation": return result(await verifierOperation(controller, task, ctx, args, signal, missionSignal));
    case "verify_invariant": return result(await verifyFinalInvariant(task,args,signal));
    case "review_final_oracle": return result(await reviewFinalOracle(ctx,task,args,signal));
    case "campaign": {
      const next = await startMission(controller, task, ctx, campaignPlanPath(args), signal);
      if (operatorWait(task)) return result(operatorWait(task));
      return result(task.preflightBlocker ? {state:"WAITING", status:"NOT VERIFIED", reason:task.preflightBlocker, next} : {next});
    }
    case "replan": return replan(controller, task, ctx, args, signal);
    case "reconcile": return result({ next: await reconcileCheckpoint(ctx) });
    case "defer": return defer(controller, task, ctx, signal);
    case "characterize_imports": {
      const check = prepareImportCheck(task, args);
      await persist(task);
      return result(check);
    }
    default: {
      if (args.action === "import_receipt") attachFunctionalReceipt(task, args.receipt);
      if (args.ratchet) task.ratchetAuthorization = args.ratchet;
      await unbindCachedGrant(task);
      let report;
      try {
        report = await controller.fullCheck(task, signal, ctx);
      } catch (error) {
        if (!signal?.aborted || missionSignal?.aborted) throw error;
        return pending(task, error.message);
      }
      delete task.ratchetAuthorization;
      await persist(task);
      if ((signal?.aborted || report.status === "CANCELLED") && !missionSignal?.aborted)
        return pending(task, "Local tool call cancelled");
      if (operatorWait(task)) return result(operatorWait(task));
      const { status, receipt, scaling, failures, receiptNotes } = report;
      const { receiptScope, executedRequiredChecks, coveredPaths, uncoveredPaths } = report;
      let next;
      if (status === "PASS" && task.refactor && task.autonomous) {
        next = await advanceVerified(controller, task, ctx, report, signal);
      } else if (status === "PASS" && !task.refactor && controller.toolDriven) {
        await controller.acceptVerification(task, ctx, signal);
      }
      const development = controller.toolDriven && await finalDevelopment(task, report);
      const repair = status === "FAIL" && failures?.some(f => f.failureKind === "TEST_ASSERTION") && implementationInstruction(task);
      const guidance = repair || (failures?.length ? "Resolve these checks and verify again, or continue independent work. " +
        "Use import_receipt for a passing scoped run in this checkout. Use characterize_imports for import test grouping." : undefined);
      return result({ status, receipt, receiptScope, executedRequiredChecks, coveredPaths, uncoveredPaths, scaling,
        guidance, failures: failures?.slice(0, 5), receiptNotes, next, ...development });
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

export async function verifierOperation(controller, task, ctx, args, signal, missionSignal, waitMs) {
  const op = args.op ?? "status";
  const session = ctx.sessionManager?.getSessionId();
  if (op === "start") {
    if (foreignOperation(task, session))
      throw new Error("Open the owning session for this verification operation");
    const record = await startOperation(task, inner => controller.fullCheck(task, inner, ctx, true), missionSignal,
      task.approved && !task.baselineReceipt ? "baseline" : "verification", session);
    if (!controller.toolDriven) return {status:"NOT VERIFIED", operation:record};
    let job;
    const autoCollect = task.autonomous && Boolean(task.refactorFinal);
    try {
      job = ctx.startAsyncJob?.("Deadlion verification", async context => {
        const settled = await waitForOperation(task, record.id, context);
        if (settled.status !== "COMPLETE" || context.signal.aborted)
          return JSON.stringify({operation:record.id, state:settled.status, reason:settled.reason});
        if (!autoCollect) return JSON.stringify({operation:record.id, state:settled.status,
          next:"Call deadlion_verify with action=operation, op=collect and id=" + record.id});
        const collected=await verifierOperation(controller, task, ctx, {op:"collect", id:record.id},
          controller.signal(ctx,context.signal));
        return JSON.stringify({operation:record.id,status:collected.status,receipt:collected.receipt,
          failures:collected.failures?.slice(0,12),next:collected.next,recovery:collected.recovery});
      }, {intent:autoCollect ? "Deliver the final verdict to the OMP agent" : "Wait for the check requested by the agent"});
    } catch {
      // If OMP has no free async slot, the operation can still be collected.
    }
    const next=job && autoCollect ? "Wait for native OMP job " + job + ". It delivers the collected verdict and any recovery work." :
      (job ? "Use native OMP wait for job " + job + ", then " : "") +
      "use action=operation with op=collect and id=" + record.id + " to retrieve the result.";
    return {status:"NOT VERIFIED", operation:record, job, next};
  }
  if (!args.id) throw new Error("Provide the operation identity");
  const saved = await operationStatus(task, args.id);
  if (saved.session && saved.session !== session) throw new Error("Open the owning session for this verification operation");
  if (op === "status") return {status:"NOT VERIFIED", operation:saved};
  if (op === "collect" && saved.collected)
    return {status:controller.toolDriven && task.refactorFinal ? saved.report?.status ?? "NOT VERIFIED" : "NOT VERIFIED",
      operation:{id:args.id, state:"ALREADY_COLLECTED"}, receipt:saved.report?.receipt,
      failures:controller.toolDriven && task.refactorFinal ? saved.report?.failures : undefined};
  if (!activeOperation(task) && task.lastOperation?.id === args.id) await restoreCompletedOperation(task, signal, session);
  if (op === "cancel") {
    const cancelled = await cancelOperation(task, args.id);
    controller.verified.delete(task.id);
    if (cancelled.kind === "baseline") delete task.baselineReceipt;
    delete task.fullGate;
    task.state = "INCOMPLETE";
    task.last = {status:"NOT VERIFIED", reason:"Verification operation cancelled"};
    await persist(task);
    return {status:"NOT VERIFIED", cancelled};
  }
  if (op !== "collect") throw new Error("Unknown operation action");
  const report = await collectVerificationOperation(controller, task, args.id, signal, waitMs);
  if (report.operation && controller.toolDriven) return {...report,
    next:"Continue useful work, or call action=operation with op=collect and the same ID to wait for the result."};
  if (report.operation) return { ...report, next:task.autonomous && (task.refactor || task.refactorFinal) ?
    `The controller is collecting ${args.id} automatically. No operator action is needed.` :
    `The controller will collect ${args.id} on the next lifecycle event; /deadlion operation status ${args.id}` };
  if (await pauseForOperator(task, report, ctx)) return operatorWait(task);
  if (report.purpose) return { ...report, next:"Baseline collected. Verify the candidate on the same task." };
  task.last = report;
  if (!task.receipts.includes(report.receipt)) task.receipts.push(report.receipt);
  if (controller.toolDriven && report.status !== "PASS") {
    const development = await finalDevelopment(task, report);
    if (development) return {...report, ...development};
    await persist(task);
    return {...report, next:"Inspect the failed checks and receipts. Repair the affected scope, revise the plan or continue independent work. Start a fresh check when its inputs or evidence have changed."};
  }
  const decision = report.status === "PASS" ? await controller.acceptVerification(task, ctx, signal) :
    await controller.correction(task, {signal}, ctx);
  return { ...report, next:decision?.reason };
}

export async function collectVerificationOperation(controller, task, id, signal, waitMs) {
  const owned = activeOperation(task)?.id === id;
  try {
    return await collectOperation(task, id, async (value, inner) => {
      if (value.failures?.some(c => c.requalification || c.restartRequired))
        return validateInputPause(task, value, inner);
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
      // The old worker's result was rejected: snapshot itself can disappear on
      // replacement. Report the fresh collection failure, never its stale evidence.
      if (error.restartRequired && !signal?.aborted && !exhausted(task) &&
          task.lastOperation?.id === id && task.lastOperation.status === "INTERRUPTED")
        return inputPauseReceipt(task, error, signal);
    }
    throw error;
  }
}

export function campaignPlanPath(args) {
  return args.path || args.plan;
}

async function replan(controller, task, ctx, args, signal) {
  if (!task?.refactor) {
    // A waiting campaign owns no milestone. The agent edits the registered plan
    // itself; this native path validates the revision, including Retires:.
    if (!args.reason) throw new Error("A rationale is required for replanning");
    const { directory, root } = await campaignWorkspace(ctx.cwd);
    const current = await read(state(directory));
    const active = await optional(reservation(directory));
    if (active && !(await liveAttempt(current, active, ctx)))
      throw new Error("Resolve the active milestone before revising the campaign");
    const spec = await planSource(root, args.path || current.path);
    const note = await revisePlan({ directory, root }, `${spec.planHash} ${args.reason}`);
    // A tool context may carry no session; the next prompt owns the handoff.
    return result({ next: ctx.sessionManager?.getSessionId?.() ? await advanceMission(controller,
      { directory, campaign: current.id, goal: current.goal }, ctx, note, signal) : note });
  }
  if (!task.autonomous || !args.plan || !args.reason)
    throw new Error("An active campaign milestone, plan and rationale are required for replanning");
  if (task.last?.receipt && task.last?.failures?.length && task.recovery?.lastDecision?.receipt !== task.last.receipt)
    recoveryDecision(task, task.last, { dispatch: false });
  await adoptTechnicalPlan(task, args.plan, args.reason, ctx);
  task.stageDeferred = true;
  await persist(task);
  const next = await advanceMission(controller, task, ctx, "Accepted technical plan revision", signal);
  return result({ next: next ?? "Recorded technical revision. Inspect campaign status." });
}


async function verifyFinalInvariant(task,{milestone,path,obligation},signal) {
  if(!task.refactorFinal || !milestone || !path || !obligation)
    throw new Error("Select the final campaign, milestone, path and named obligation");
  const name=milestone+" "+obligation+" "+path;
  const campaign=await read(state(task.refactorFinal));
  const binding=campaign.checkCatalog?.finalBindings?.find(row=>row.name===name);
  if(!binding)throw new Error("Bind this exact final invariant before checking it");
  const timeout=Math.min(operationTimeout(task),timeLeft(task));
  if(timeout<=0)throw new Error("Verification budget exhausted");
  const deadline=Date.now()+timeout;
  signal=signal ? AbortSignal.any([signal,AbortSignal.timeout(Math.floor(timeout))]) : AbortSignal.timeout(Math.floor(timeout));
  const options=()=>({cwd:task.root,signal,timeout:Math.max(1,deadline-Date.now()),maxBytes:8<<20});
  await verifyToolInputs(task,options());
  const current=await snapshot(task.root,options());
  const source=digest(JSON.stringify(current));
  if(source!==task.finalCheckpoint)throw new Error("Final campaign checkout differs from its accepted checkpoint");
  const final=await prepareMilestoneSchedule(task,current);
  const selected=task.policy.checks.find(row=>row.campaignCatalog && row.name===name);
  if(!selected)throw new Error("The exact final invariant is missing from the approved schedule");
  const tools=toolIdentity(await verifyToolInputs(task,options()));
  const check=await campaignPytestCheck(task,selected,current,{current,final},options);
  const after=await read(state(task.refactorFinal));
  if(await hashTree(task,options())!==source || tools!==toolIdentity(await verifyToolInputs(task,options())) ||
      after.checkpoint!==source || after.checkCatalog?.finalBindingHash!==campaign.checkCatalog.finalBindingHash)
    throw new Error("Final invariant inputs changed during execution");
  const node=binding.invariants[0];
  const passed=check?.status==="PASS" && check.execution?.passedNames?.filter(item=>item===node).length===1;
  return {status:passed?"PASS":"NOT VERIFIED",name,node,source,scope:"registered final invariant",
    reason:passed?undefined:check?.reason??"No successful execution of the exact bound node",
    next:"The full campaign verdict still requires final verification."};
}

function result(data) {
  return { content: [{ type: "text", text: JSON.stringify(data) }], details: { receipt: data.receipt } };
}

async function advanceVerified(controller, task, ctx, report, signal) {
  await completeMilestone(task, report);
  await persist(task);
  return advanceMission(controller, task, ctx, "Verified milestone " + task.refactor.id, signal);
}

async function defer(controller, task, ctx, signal) {
  if (!task.last?.failures?.length || !task.autonomous || !task.refactor)
    throw new Error("An autonomous milestone and a recorded failed check are required.");
  const next = await continueAfterFailure(controller, task, ctx, task.last.failures[0].reason, signal);
  return result({ next: next ?? task.blocker ?? "Dependent work remains open. Inspect the campaign DAG." });
}
