import { randomUUID } from "node:crypto";
import { commands } from "./commands.mjs";
import { mkdir } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { approvalHash, contractChallenge, effectivePolicy, freezeInputs, incremental, openTask, persist, read,
  digest, restoreTask, resumeTask, save, scripts, snapshot, stateHome } from "./evidence.mjs";
import { editPaths, feedback } from "./diagnostics.mjs";
import { execute } from "./process.mjs";
import { diagnosticRequest, diagnostics, fileIdentity, requiredPythonProbe, hover, observedDiagnostic, saveDiagnostic } from "./lsp.mjs";
import { design, permitsDesignTool } from "./design.mjs";
import { diagnosticSnapshotAttempt, withLspDeadline } from "./lsp-deadline.mjs";
import { semgrepResult } from "./semgrep.mjs";
import { verify, verifyToolInputs } from "./gate.mjs";
import { requalify } from "./requalify.mjs";
import { approvalMessage, operatorFailure, operatorWait, pauseForOperator, waitReason } from "./approval-wait.mjs";
import { reviseArtifactPolicy } from "./policy-revision.mjs";
import { lifecycleContext } from "./omp-compat.mjs";
import { authorizeRefactorTool, createBoundMilestone, completeMilestone, milestonePrompt, refactorCommand } from "./refactor.mjs";
import { activateMilestone, loadReservedTask, optional as readable, parkMilestone, reservation as campaignReservation, saveMissionBudget, state as campaignState } from "./refactor-state.mjs";
import { acknowledgeCheckout, interrupted, movedCheckout, observeVerifiedCommit, outcome, recordVerdict, rejectPrompt, showTaskStatus } from "./task-input.mjs";
import { budgetStatus, chargeAnalysis, chargeTokens, exhausted, limit, migrateExecution, timeLeft, updateBudget } from "./execution.mjs";
import { dispatchRecovery, handoffDetails, recoveryContext } from "./recovery.mjs";
import { correction } from "./correction.mjs";
import { advanceMission, commitMission } from "./mission.mjs";
import { showCampaign } from "./campaign-context.mjs";
import { automateCampaign } from "./campaign-automation.mjs";
import { planningTurn } from "./campaign-planning-turn.mjs";
import { loadTask, taskEntry as entry, terminal } from "./task-selection.mjs";
import { hashTree, measureBaseline, registerVerifier, requiresLongOperation, reusableReceipt, verifierOperation } from "./task-verification.mjs";
import { activeOperation, foreignOperation, onOperationSettled, parkOperation, restoreCompletedOperation, startOperation, stopOperations } from "./operations.mjs";
import { captureImportCheck, startImportCheck } from "./import-evidence.mjs";
import { Startup, preparationSignal, preparing, refusedCommand } from "./startup.mjs";
// Across OMP factory instances, share only unambiguous parent identities.
const owners = new Map();
const delegates = new WeakMap();
function locateParent(ctx) {
  const matches = [...owners.values()].filter(o => o.agent === ctx.agent.parentId && (o.cwd === ctx.cwd || o.task.refactor));
  return matches.length === 1 ? matches[0].task : undefined;
}
const transitionEntry = "deadlion.engineering.transition";
const engineeringControls = new Set(["deadlion.policy", "deadlion.preparing", "deadlion.unavailable",
  "deadlion.waiting", "deadlion.campaign", "deadlion.operation", "deadlion.current-milestone"]);
const controlMessage = m => m.role === "custom" && engineeringControls.has(m.customType);
export class EngineeringSession {
  constructor(pi, startupSlice, { toolDriven = false } = {}) {
    this.pi = pi;
    this.startup = new Startup(startupSlice);
    this.toolDriven = toolDriven;
  }
  tasks = new Map();
  campaigns = new Map();
  unavailable = new Set();
  checkoutConflicts = new Map();
  pendingLsp = new Map();
  lastScan = new Map();
  timers = new Map();
  verified = new Map();
  seen = new Map();
  active = new Map();
  selections = new Map();
  nativeGoals = new Map();
  blockingContinuations = new Map();
  session(ctx) { return ctx.sessionManager?.getSessionId() ?? ctx.cwd; }
  preparing(ctx) { return this.startup.blocked(this.session(ctx),ctx); }
  async nativePlan(ctx, parkPreflight = false) {
    const key = this.session(ctx);
    const current = this.tasks.get(key);
    if (current && !current.preflightBlocker) return false;
    if (this.campaigns.has(key) || this.selections.has(key) ||
        this.nativeGoals.has(key) || this.preparing(ctx) || this.checkoutConflicts.has(key) ||
        process.env.DL_ENGINEERING_POLICY || process.env.DL_PERF_CONTRACT ||
        process.env.DL_OPERATION_COLLECTOR === "supervisor") return false;
    const modes = ctx.sessionModes?.getState();
    if (modes?.plan?.status !== "active" && (modes?.goal?.status === "active" ||
        modes?.vibe?.status === "active" || modes?.loop?.status === "active")) return false;
    const branch = ctx.sessionManager?.getBranch?.() ?? [];
    const mode = branch.findLast(e => e.type === "mode_change");
    if (modes?.plan?.status !== "active" && mode?.mode !== "plan" &&
        !(mode?.mode === "none" && typeof mode.data?.approvedPlanFilePath === "string")) return false;
    const transition = branch.findLast(e => e.type === "custom" && e.customType === transitionEntry);
    if (transition?.data?.command) return false;
    const reference = branch.findLast(e => e.type === "custom" && e.customType === entry);
    if (reference?.data?.campaign) return false;
    if (!reference) return !current;
    const parked = branch.findLast(e => e.type === "custom" && e.customType === "deadlion.native-plan");
    const epoch = branch.findLast(e => e.type === "mode_change" && e.mode === "plan")?.id;
    if (!current && parked?.data?.reference && parked.data.reference === reference.id &&
        parked.data.plan === epoch && parked.data.transition === transition?.id) return true;
    if (!parkPreflight || !reference.id) return false;
    // A failed initial capability probe is not an owned campaign. Park only
    // an untouched baseline, retaining its task and all evidence for inspection.
    try {
      const task = current ?? await restoreTask(ctx, entry);
      if (task?.state !== "WAITING" || !task.preflightBlocker || task.refactor || task.refactorFinal ||
          task.campaign || task.baselineCapture || task.policyFile || task.contract || task.nativeGoal ||
          task.receipts?.length || task.lastOperation || operatorWait(task)) return false;
      if (digest(JSON.stringify(await snapshot(ctx.cwd))) !== task.baselineHash) return false;
      this.pi.appendEntry("deadlion.native-plan", { reference: reference.id, plan: epoch, transition: transition?.id });
      this.release(ctx, task);
      this.tasks.delete(key);
      showTaskStatus(ctx);
      return true;
    } catch { return false; } // Unreadable selection or checkout: retain enforcement.
  }
  collectStartup(ctx,signal) {
    return this.startup.collect(this.session(ctx),ctx,signal);
  }

  async taskFor(ctx, prompt = "", newRequest = false, existingOnly = false, verify = false) {
    const key = this.session(ctx);
    if (!ctx[preparationSignal] && this.preparing(ctx)) throw new Error(preparing);
    if (await this.nativePlan(ctx)) return;
    if (!newRequest && !existingOnly && this.unavailable.has(key)) return;
    const prior = this.tasks.get(key);
    const recorded = newRequest && ctx.sessionManager?.getBranch().filter(e =>
      e.type === "custom" && e.customType === transitionEntry).at(-1);
    const chosen = newRequest ? this.selections.get(key) ?? recorded?.data : undefined;
    const selection = chosen?.command;
    if (selection) {
      this.selections.delete(key);
      this.pi.appendEntry?.(transitionEntry, { command: null });
    }
    const pending = loadTask(this, ctx, { prior, selection, expected: chosen?.expected, newRequest, existingOnly, prompt, verify });
    this.tasks.set(key, pending);
    try {
      const task = await pending;
      if (this.tasks.get(key) === pending) {
        if (task) this.tasks.set(key, task);
        else this.tasks.delete(key);
      }
      return task;
    } catch (error) {
      if (this.tasks.get(key) === pending) {
        if (prior) this.tasks.set(key, prior);
        else this.tasks.delete(key);
      }
      throw error;
    }
  }

  async resumeReserved(ctx, id) {
    const task = migrateExecution(await loadReservedTask(ctx, join(stateHome(), id), id));
    if (!waitReason(task)) resumeTask(task, "resume");
    await activateMilestone(ctx, task, ctx[preparationSignal]);
    ctx[preparationSignal]?.throwIfAborted();
    this.rememberTask(task);
    return task;
  }

  async createTask(ctx, prompt, milestone, autonomous = false, signal = this.signal(ctx), expected) {
    const created = milestone ? await createBoundMilestone(ctx, prompt, milestone, autonomous, signal, expected) :
      await openTask(ctx, prompt, undefined, signal);
    signal?.throwIfAborted();
    this.rememberTask(created);
    this.campaigns.delete(this.session(ctx));
    return created;
  }

  rememberTask(task) {
    this.pi.appendEntry?.(entry, task.campaign ? { directory: task.directory, campaign: task.campaign } :
      { directory: task.directory, id: task.id });
  }
  release(ctx, task) {
    const key = this.session(ctx);
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
    this.active.get(key)?.abort();
    this.active.delete(key);
    if (owners.get(key)?.controller === this) owners.delete(key);
    if (!task) return;
    this.lastScan.delete(task.id);
    this.verified.delete(task.id);
    this.seen.delete(task.id);
    delegates.delete(task);
    for (const [id, pending] of this.pendingLsp) if (pending.task === task.id) this.pendingLsp.delete(id);
  }

  async transition(command, ctx) {
    const key = this.session(ctx);
    if (this.preparing(ctx)) {
      if (command !== "stop") throw new Error(preparing);
      if (!await this.startup.cancel(key)) {
        ctx.abort?.();
        return "Request cancelled; the pending preparation cannot authorize work.";
      }
    }
    if (command === "refactor run --plan-checks" || /^refactor automate(?:\s|$)/.test(command)) {
      const delegate = command === "refactor run --plan-checks";
      const approval = delegate ? undefined : command.slice("refactor automate".length).trim();
      if ((delegate || approval) && ctx.isIdle?.() === false) throw new Error("Stop the active turn before delegating campaign checks");
      const result = await automateCampaign(ctx, {delegate, approval}, this.signal(ctx));
      if (result.status === "DELEGATED") {
        this.release(ctx, await this.tasks.get(key));
        this.tasks.delete(key);
        this.campaigns.delete(key);
        this.rememberTask({campaign:result.campaign,directory:result.directory});
      }
      return result;
    }
    if (command === "refactor" || command.startsWith("refactor ")) {
      const current = await this.taskFor(ctx, "", false, true);
      if (activeOperation(current)) throw new Error("Collect or cancel the pending verification operation first");
      const check = async task => {
        task.enforcement = lifecycleContext(this.pi, ctx);
        return verify(task, this.signal(ctx), Infinity, this.semanticProbe(task));
      };
      return refactorCommand(command, ctx, check, (value, expected) => this.select(key, value, expected), verifyToolInputs, this.signal(ctx));
    }
    const task = await this.taskFor(ctx, "", false, true);
    const view = this.campaigns.get(key);
    if (view && !task) return view.text;
    if (command.startsWith("operation ")) {
      const [, op, id, ...extra] = command.trim().split(/\s+/);
      if (!task || !["status","collect","cancel"].includes(op) || !id || extra.length)
        throw new Error("Use /deadlion operation status|collect|cancel <id> in the owning session.");
      const response = await verifierOperation(this, task, ctx, {op, id}, this.signal(ctx));
      const pending = task.recovery?.pending;
      if (op === "collect" && pending && pending.message === response.next) {
        pending.collectSession = key;
        await persist(task);
      }
      if (op === "collect" && process.env.DL_OPERATION_RESULT_FILE)
        await save(process.env.DL_OPERATION_RESULT_FILE, {id, result:response});
      return response;
    }
    if (activeOperation(task ?? {}) && command !== "stop") throw new Error("Collect or cancel the pending verification operation first");
    if (command === "budget" || command.startsWith("budget ")) return this.changeBudget(task, key, command);
    if (command.startsWith("requalify ")) return requalify(this, task, key, command.slice("requalify ".length).trim());
    if (operatorWait(task)) return approvalMessage(operatorWait(task));
    if (command.startsWith("contract ")) {
      if (this.active.has(key)) throw new Error("Stop the active turn before changing its approved contract");
      return this.contract(task, command.slice("contract ".length).trim());
    }
    if (command.startsWith("artifacts ") || command.startsWith("policy ")) {
      if (this.active.has(key)) throw new Error("Stop the active turn before approving additional checks");
      const result = await reviseArtifactPolicy(task, command.slice(command.indexOf(" ") + 1).trim(),ctx);
      if (task) this.verified.delete(task.id);
      return result;
    }
    if (command === "stop") {
      if (task && !terminal.has(task.state)) {
        task.state = "INCOMPLETE";
        task.last = { status: "NOT VERIFIED", reason: "Stopped by the operator" };
        await stopOperations(task).catch(() => {});
        this.release(ctx, task);
        ctx.abort?.();
        await outcome(task, ctx);
        await parkMilestone(task);
      }
      return "Engineering task stopped.";
    }
    if (command === "retry") {
      if (!task) throw new Error("No engineering task to retry");
      const report = await this.fullCheck(task, undefined, ctx);
      task.last = report;
      await persist(task);
      return `${report.status} · ${report.receipt}`;
    }
    if (command !== "new" && !task) throw new Error("No engineering task to " + command);
    if (["resume","continue"].includes(command)) {
      if (task.cwd!==ctx.cwd) throw new Error("Resume in the original checkout");
      if (this.active.has(key)) throw new Error("Stop the active turn before reviewing the checkout");
      const moved=await movedCheckout(task);
      if (moved.external.length) {
        if (task.refactor || task.refactorFinal)
          throw new Error("Use the campaign checkpoint recovery commands for a moved campaign");
        await acknowledgeCheckout(task);
        this.verified.delete(task.id);
      }
    }
    this.select(key, command);
    return `Next prompt will ${command === "new" ? "start a new task" : command + " the task"}.`;
  }

  // Operator-only: a contract that arrives after edits is frozen at a reviewed
  // revision, then adopted by an explicit challenge the model cannot mint.
  async contract(task, value) {
    if (!task) throw new Error("No engineering task for a contract");
    const [operation, ...words] = value.split(/\s+/);
    if (operation === "propose") {
      if (task.refactor || task.refactorFinal) throw new Error("Adopt a contract before starting a campaign");
      if (!words[0]) throw new Error("Provide the contract path to propose");
      const path = resolve(task.cwd, words[0]);
      const revision = words[1] ?? task.base;
      if (!revision) throw new Error("The original revision is unknown; name a reviewed commit");
      const resolved = await execute(["git", "rev-parse", "--verify", "--end-of-options", revision + "^{commit}"],
        { cwd: task.root, timeout: 5000 });
      if (resolved.code) throw new Error("approved contract revision unavailable");
      const directory = join(task.directory, "contracts", randomUUID());
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const frozen = await freezeInputs(task, path, directory, resolved.stdout.trim());
      const proposal = { path: relative(task.root, path), revision: resolved.stdout.trim(), directory,
        frozen: frozen.path, frozenHash: frozen.hash, reason: "Late contract adoption" };
      task.contractProposal = proposal;
      await persist(task);
      return JSON.stringify({ ...proposal, challenge: contractChallenge(task, proposal) });
    }
    if (operation === "approve") {
      const proposal = task.contractProposal;
      if (!proposal) throw new Error("No contract proposal to approve");
      if (!words[0]) throw new Error("Provide the contract challenge to approve");
      if (contractChallenge(task, proposal) !== words[0])
        throw new Error("Contract challenge is stale or tampered");
      if (await approvalHash({ directory: proposal.directory }) !== proposal.frozenHash)
        throw new Error("Frozen contract fixtures changed");
      const check = await execute([join(scripts, "dl-contract"), proposal.frozen], { cwd: task.root, timeout: 5000 });
      if (check.code) throw new Error("dl-contract: " + String(check.stdout || check.stderr).slice(0, 350));
      const record = await read(proposal.frozen);
      const candidate = resolve(task.root, record.benchmark?.candidate_root ?? relative(task.root, resolve(task.root, proposal.path, "..")));
      if (candidate !== task.root && !candidate.startsWith(task.root + "/")) throw new Error("invalid candidate_root");
      task.contractRevisions = [...task.contractRevisions ?? [], {previous: task.approvalHash, ...proposal, approvedAt: Date.now()}];
      task.contract = resolve(task.root, proposal.path);
      task.candidate = candidate;
      const modes = ["Standard", "Performance", "Research", "Evolution"];
      task.mode = modes[Math.max(modes.indexOf(task.mode), modes.indexOf(record.mode))];
      if (task.route) task.route.mode = task.mode;
      task.approved = proposal.frozen;
      task.approvalHash = proposal.frozenHash;
      task.approvalDirectory = join(proposal.directory, "approved");
      delete task.contractProposal;
      delete task.baselineReceipt;
      delete task.fullGate;
      delete task.contractIssue;
      delete task.comparativeIssue;
      this.verified.delete(task.id);
      task.designIssue = await design(task);
      await persist(task);
      return "Contract approved for " + task.id;
    }
    throw new Error("Use contract propose <path> [revision] or contract approve <challenge>.");
  }

  async changeBudget(task, key, command) {
    if (!task) throw new Error("No engineering task to budget");
    if (command === "budget") return budgetStatus(task);
    if (this.active.has(key)) throw new Error("Stop the active turn before changing its budget");
    const updated = { ...task, budgetChanges: [...task.budgetChanges ?? []] };
    const change = updateBudget(updated, command.slice(7));
    await saveMissionBudget(updated, change);
    Object.assign(task, updated);
    await persist(task);
    return `${task.id} · ${budgetStatus(task)}`;
  }

  select(key, command, expected) {
    const selection = { command, ...(expected && {expected}) };
    this.selections.set(key, selection);
    this.pi.appendEntry?.(transitionEntry, selection);
  }

  semanticProbe(task) {
    if (!this.pi.getActiveTools?.().includes("lsp")) return;
    if (task.policy.trustProject || task.policy.requireLsp || task.policy.native) return diagnostics;
    if (task.catalogRevision && (task.refactor || task.refactorFinal)) return requiredPythonProbe;
  }

  signal(ctx, signal) {
    const current = ctx && this.active.get(this.session(ctx))?.signal;
    const sources = [current, signal, ctx?.[preparationSignal]].filter(Boolean);
    return sources.length > 1 ? AbortSignal.any(sources) : sources[0];
  }
  async fullCheck(task, signal, ctx, fromOperation = false) {
    if (ctx && !fromOperation && this.preparing(ctx)) throw new Error(preparing);
    if (operatorWait(task)) return task.last;
    if (task.preflightBlocker) throw new Error(task.preflightBlocker);
    // Direct slash commands must not bypass a pending checkout conflict.
    if (ctx && (this.checkoutConflicts.has(this.session(ctx)) || !this.active.has(this.session(ctx)))) {
      const moved=await movedCheckout(task);
      if (moved.external.length) throw new Error("Checkout review required; use /deadlion resume after reviewing the changes.");
    }
    if (!fromOperation && activeOperation(task)) throw new Error("Collect or cancel the pending verification operation first");
    this.verified.delete(task.id);
    delete task.fullGate;
    if (ctx) task.enforcement = lifecycleContext(this.pi, ctx);
    signal = this.signal(ctx, signal);
    const reason = exhausted(task);
    if (reason) throw new Error(reason);
    const baseline = !task.baselineReceipt && (task.designIssue?.startsWith("Run deadlion_verify") ||
      task.approved && task.mode !== "Standard");
    const report = baseline ? await measureBaseline(task, signal) : await verify(task, signal, Infinity, this.semanticProbe(task));
    if (fromOperation && operatorFailure(report)) return report;
    if (await pauseForOperator(task, report, ctx)) return report;
    if (baseline) return report;
    if (report.elapsedMs >= 18000) task.longGate = true;
    task.last = report;
    task.receipts.push(report.receipt);
    if (!report.failures?.some(f => /timeout|time slice|cancelled|budget exhausted/i.test(f.reason ?? ""))) {
      this.verified.set(task.id, report);
      task.fullGate = report;
    }
    if (report.status === "PASS" && report.verifiedBytes) task.lastVerifiedBytes = report.verifiedBytes;
    await persist(task);
    return report;
  }

  async before_agent_start(event, ctx) {
    if (ctx.agent?.kind === "sub" || await this.nativePlan(ctx, true)) return;
    const key = this.session(ctx);
    const pending = this.startup.jobs.get(key);
    if (!pending && this.preparing(ctx)) {
      const reason = "Another controller owns preparation for this session.";
      this.checkoutConflicts.set(key,reason);
      this.unavailable.add(key);
      return {message:{customType:"deadlion.unavailable",display:false,content:reason}};
    }
    // Some OMP versions prepare even their own hidden stop continuation. Join
    // that still-gated job instead of restarting it with the control message.
    if (pending?.continuation && pending.cwd === ctx.cwd && !event.images?.length &&
        event.prompt === pending.continuation) return;
    return this.startup.begin(key,ctx,(scoped,job) => this.prepareRequest(event,scoped,key,job),
      usage => this.accountTurn({message:{usage}},ctx));
  }

  async prepareRequest(event,ctx,key,job) {
    this.unavailable.delete(key);
    this.checkoutConflicts.delete(key);
    showTaskStatus(ctx, "Deadlion: preparing request…");
    let task;
    try {
      const nativeGoal = this.nativeGoals.get(this.session(ctx));
      task = await this.taskFor(ctx, nativeGoal?.objective ?? event.prompt, true);
      job.abort.signal.throwIfAborted();
      if (!task && this.campaigns.has(key)) return await showCampaign(ctx, this.campaigns.get(key));
      if (operatorWait(task)?.requalification && (task.autonomous || task.nativeGoal))
        await verifyToolInputs(task, { signal: job.abort.signal }, { coreOnly: true }).catch(() => {});
      job.abort.signal.throwIfAborted();
      const reason = waitReason(task);
      if (reason) {
        showTaskStatus(ctx, reason);
        return { message: { customType: "deadlion.waiting", display: false, content: reason } };
      }
      if (nativeGoal && !task.nativeGoal) task.nativeGoal = nativeGoal.id;
      if (task.refactor) await activateMilestone(ctx, task, job.abort.signal);
      job.abort.signal.throwIfAborted();
      await this.prepareTask(task, ctx);
      job.abort.signal.throwIfAborted();
      const pending = task.recovery?.pending;
      if (pending?.collectSession === key && pending.record.receipt === task.last?.receipt)
        await dispatchRecovery(this, task, key, pending);
      else this.blockingContinuations.delete(key);
      return await this.policyMessage(task);
    } catch (error) {
      if (job.abort.signal.aborted) throw error;
      if (task?.refactor || this.campaigns.has(key) || job.detached && error.budget) error.checkoutConflict = true;
      this.unavailable.add(key);
      if (error.budget) this.checkoutConflicts.set(key,error.message);
      if (error.checkoutConflict) {
        this.checkoutConflicts.set(key,error.message);
        // Stop an owned worker, but do not change the stored baseline or
        // accept a prior verdict. Leave the host's input lifecycle alone.
        const prior=task??await this.tasks.get(key);
        if (activeOperation(prior) && !foreignOperation(prior, ctx.sessionManager?.getSessionId())) await stopOperations(prior).catch(()=>{});
      }
      this.release(ctx, task);
      return rejectPrompt(error, ctx, event.prompt, () => !job.detached && !job.abort.signal.aborted);
    }
  }

  async policyMessage(task) {
    const skills = task.mode === "Standard" ? "workflow, unix-design, build and verify" :
      "workflow, unix-design, decompose, write-plan, performance, build and verify";
    const policy = await effectivePolicy(task);
    return { message: { customType: "deadlion.policy", display: false,
      content: `Deadlion ${task.mode} (${task.kind}). Correctness, safety and approved resource limits take priority over simplicity. ` +
      `Use applicable ${skills} skills. Check algorithm, data structures, repeated work, allocations and invariants. ` +
      "Use the autonomous OMP workflow. Update technical plans yourself. Run deadlion_verify, resolve failures and deliver the verified result for review. " +
      `Effective policy: ${policy.source}, SHA256 ${policy.hash}; project policy ${policy.projectPolicy.status}. ` +
      "Use native deadlion_verify actions to manage setup, campaign, new and retry yourself. Ask a genuine user decision through OMP, never by handing back a slash command. " +
      (policy.projectPolicy.status === "INACTIVE" ? "Do not execute the discovered project policy without operator approval. " : "") +
      (task.designIssue ?? "Supply executable evidence.") + " " + milestonePrompt(task.refactor?.step, task.recoveredCandidate) } };
  }

  async prepareTask(task, ctx) {
    delete task.blocker;
    const key = this.session(ctx);
    task.enforcement = lifecycleContext(this.pi, ctx);
    if (!this.active.has(key)) this.active.set(key, new AbortController());
    const generation = this.active.get(key);
    task.semgrepTools = this.pi.getActiveTools?.().filter(name => /semgrep/i.test(name)) ?? [];
    owners.set(key, { controller:this, cwd:ctx.cwd, agent:ctx.agent?.id, task, ctx });
    clearTimeout(this.timers.get(key));
    const remaining = limit(task.deadline) - Date.now();
    if (!this.toolDriven && remaining <= 2 ** 31 - 1) {
      const timer = setTimeout(async () => {
        if (this.active.get(key) !== generation || terminal.has(task.state)) return;
        generation.abort();
        await this.pauseForBudget(task, ctx, "wall-clock budget exhausted");
      }, Math.max(1, remaining));
      timer.unref();
      this.timers.set(key, timer);
    }
    await restoreCompletedOperation(task, this.signal(ctx), ctx.sessionManager?.getSessionId(), this.toolDriven ? undefined : {
      run: signal => this.fullCheck(task, signal, ctx, true), inputs: verifyToolInputs,
    });
    if (activeOperation(task)) {
      showTaskStatus(ctx, "Waiting for verification operation " + task.lastOperation.id);
      return;
    }
    task.designIssue = await design(task);
    ctx[preparationSignal]?.throwIfAborted();
    if (generation.signal.aborted) throw Object.assign(new Error(exhausted(task) ?? "Mission cancelled"),{budget:true});
    task.state = task.designIssue ? "DESIGN" : "IMPLEMENTATION";
    await persist(task);
    showTaskStatus(ctx, "Deadlion: working…");
  }

  async tool_call(event, ctx) {
    // Conversation grants no execution permission and creates no evidence.
    if (ctx.agent?.kind !== "sub" && event.toolName === "ask") return;
    if (this.preparing(ctx)) {
      if (ctx.agent?.kind !== "sub" && event.toolName === "deadlion_verify" && event.input?.action === "prepare") return;
      return {block:true,reason:preparing};
    }
    const management = event.toolName === "deadlion_verify" &&
      ["plan_checks","approve_checks","bind_invariant","retry","setup","replan","reconcile"].includes(event.input?.action);
    const conflict=this.checkoutConflicts.get(this.session(ctx));
    if (conflict) {
      // Only native inspection and the native recovery actions are allowed until
      // the conflict is resolved; arbitrary shell/eval is not read-only.
      if (management || ["read","grep","find","ls"].includes(event.toolName)) return;
      return {block:true,reason:"Checkout review required. Conversation and read-only inspection remain available. "+conflict};
    }
    let task;
    try {
      const retryView = event.toolName === "deadlion_verify" && this.campaigns.get(this.session(ctx))?.decision.kind === "diverged" &&
        (!event.input?.action || event.input.action === "verify");
      task = ctx.agent?.kind === "sub" ? locateParent(ctx) : await this.taskFor(ctx, "", false, false, retryView);
    }
    catch (error) {
      if (error.checkoutConflict && !["read","grep","find","ls"].includes(event.toolName)) return {block:true, reason:error.message};
      return { additionalContext: "Deadlion verification unavailable: " + error.message };
    }
    const view = this.campaigns.get(this.session(ctx));
    if (view?.decision.kind === "waiting" && !task && ctx.agent?.kind !== "sub") {
      if (event.toolName === "todo") return; // Session notes, never campaign evidence.
      if (management) return;
    }
    if (view && !task && !["read", "grep", "find", "ls"].includes(event.toolName) && !management) {
      // The owner may amend the registered plan in a waiting campaign; the
      // replan action still has to validate and register it before any work.
      if (await planAmendment(event, view)) return;
      return {block: true, reason: view.text};
    }
    if (!task) return;
    const waiting = waitReason(task);
    if (waiting && !["read","grep","find","ls","deadlion_verify"].includes(event.toolName))
      return {block:true, reason:waiting};
    const reason = exhausted(task);
    if (reason) return { block: true, reason };
    if (activeOperation(task) && !["read", "grep", "find", "ls", "deadlion_verify"].includes(event.toolName))
      return { block: true, reason: "Collect or cancel the current verification operation before changing the checkout" };
    if (task.refactor) {
      const reason = await authorizeRefactorTool(task, event, ctx, editPaths(event));
      if (reason) return { block: true, reason };
    }
    if (task.designIssue && !await permitsDesignTool(event, ctx))
      return task.designIssue.startsWith("Run deadlion_verify") ? { block: true, reason: task.designIssue } :
        { additionalContext: task.designIssue };
    await startImportCheck(task, event, ctx);
    if (task.semgrepTools?.includes(event.toolName))
      this.pendingLsp.set(event.toolCallId, { task: task.id, source: await hashTree(task) });
    if (ctx.agent?.kind !== "sub" && diagnosticRequest(event)) {
      const fileHash = await this.diagnosticFileIdentity(task, ctx, event.input.file);
      const source = fileHash && await this.diagnosticSnapshot(task, ctx);
      if (source || fileHash)
        this.pendingLsp.set(event.toolCallId, { task: task.id, source, file: event.input.file, fileHash });
    }
  }

  async before_subagent_spawn(event, ctx) {
    if (this.preparing(ctx)) return {block:true,reason:preparing};
    if (this.checkoutConflicts.has(this.session(ctx)))
      return {block:true,reason:"Checkout review required before delegating work"};
    const task = ctx.agent?.kind === "sub" ? locateParent(ctx) : await this.taskFor(ctx, "", false, true);
    if (activeOperation(task)) return {block:true, reason:"Cannot delegate edits during an owned verification operation"};
    const waiting = waitReason(task);
    if (waiting) return {block:true, reason:waiting};
    if (!task && this.campaigns.has(this.session(ctx))) return {block:true,reason:this.campaigns.get(this.session(ctx)).text};
    if (!task?.refactor) return;
    const scopes = task.refactor.step.owners;
    if (!delegates.has(task)) delegates.set(task, new Set());
    const delegated = delegates.get(task);
    if (ctx.agent?.kind === "sub" || !Object.hasOwn(scopes, event.agent) || delegated.has(event.agent))
      return { block: true, reason: "Milestone requires a unique subagent with an assigned scope" };
    delegated.add(event.agent);
  }

  async tool_result(event, ctx) {
    if (this.preparing(ctx)) return;
    const sub = ctx.agent?.kind === "sub";
    const task = sub ? locateParent(ctx) : await this.taskFor(ctx);
    if (!task || waitReason(task)) return;
    if (sub) await save(join(task.directory, "sub-" + randomUUID() + ".json"), {
      agent: ctx.agent, tool: event.toolName, paths: editPaths(event), error: event.isError });

    if (!sub) {
      if (["bash","eval","python","patch","apply_patch"].includes(event.toolName)) {
        // A failed observation is not permission to rebase or accept a commit.
        await observeVerifiedCommit(task,{signal:this.signal(ctx)}).catch(()=>false);
      }
      await captureImportCheck(task, event);
      await this.collectSemantic(task, event, ctx);
    }
    if (!["edit", "write"].includes(event.toolName)) {
      event = await this.opaqueEdit(task, event, ctx);
      if (!event) return;
    }
    await this.writethrough(task, event, ctx, sub);
    if (!this.seen.has(task.id)) this.seen.set(task.id, new Set());
    const started = Date.now();
    if (timeLeft(task, started) <= 0) return;
    try { return await feedback(task, event, ctx, this.seen.get(task.id), this.semanticProbe(task) === diagnostics && hover, this.signal(ctx)); }
    catch (error) { return { additionalContext: "Deadlion incremental analysis NOT VERIFIED: " + error.message }; }
    finally { chargeAnalysis(task, started); }
  }

  async opaqueEdit(task, event, ctx) {
    if (!["bash", "eval", "python", "patch", "task"].includes(event.toolName) ||
        timeLeft(task) < 2000 || Date.now() - (this.lastScan.get(task.id) ?? 0) < 1500) return;
    this.lastScan.set(task.id, Date.now());
    let paths;
    try { paths = await incremental(task, this.signal(ctx)); }
    catch { return; } // The final gate reconciles the full tree.
    return { ...event, input: { paths } };
  }

  async writethrough(task, event, ctx, sub) {
    const perFile = event.details?.perFileResults ?? [event.details ?? {}];
    for (const item of perFile) {
      const path = item.path ?? event.input.path;
      if (item.diagnostics && path) {
        const evidence = { file: path, ...item.diagnostics };
        await save(join(task.directory, "lsp-" + randomUUID() + ".json"), evidence);
        if (!sub && item.diagnostics.errored) await this.recordDiagnostic(task, ctx,
          { ...evidence, status: "FAIL", output: item.diagnostics.messages, source: "omp:writethrough" });
      }
    }
  }

  async turn_end(event, ctx) {
    if (this.startup.charge(this.session(ctx),event.message?.usage)) return;
    if (this.preparing(ctx)) return;
    return this.accountTurn(event,ctx);
  }

  async accountTurn(event,ctx) {
    if (this.unavailable.has(this.session(ctx))) return;
    const sub = ctx.agent?.kind === "sub";
    const task = sub ? locateParent(ctx) : await this.tasks.get(this.session(ctx));
    if (!task && !sub) return planningTurn(ctx, this.campaigns.get(this.session(ctx))?.decision, event, true);
    if (!task || terminal.has(task.state)) return;
    const reason = chargeTokens(task, event.message?.usage);
    if (reason) {
      const parent = sub && [...owners.values()].find(owner => owner.task === task)?.ctx;
      return this.pauseForBudget(task, parent || ctx, reason);
    }
    await persist(task);
  }

  async pauseForBudget(task, ctx, reason) {
    await stopOperations(task).catch(() => {});
    task.state = "INCOMPLETE";
    task.last = { status: "NOT VERIFIED", reason };
    if (this.preparing(ctx)) this.checkoutConflicts.set(this.session(ctx),reason);
    try { await outcome(task, ctx); } finally { if (!this.preparing(ctx)) ctx.abort?.(); }
  }

  async agent_end(event, ctx) {
    if (this.preparing(ctx)) {
      const last=event.messages?.findLast(m => m.role === "assistant");
      if (event.willContinue || !["error","aborted"].includes(last?.stopReason) ||
          !await this.startup.cancel(this.session(ctx))) return;
    }
    if (event.willContinue || this.unavailable.has(this.session(ctx))) return;
    if (ctx.agent?.kind === "sub") {
      const parent = locateParent(ctx);
      if (parent) delegates.get(parent)?.delete(ctx.agent.name);
      return;
    }
    const task = await this.tasks.get(this.session(ctx));
    const last = event.messages?.filter(m => m.role === "assistant").at(-1);
    if (!task || terminal.has(task.state) || !["aborted","error"].includes(last?.stopReason)) return;
    await stopOperations(task);
    task.state = last.stopReason === "aborted" ? "CANCELLED" : "INCOMPLETE";
    await outcome(task, ctx);
  }

  async session_shutdown(_event, ctx) {
    const key = this.session(ctx);
    const settled = await this.startup.cancel(key,true);
    // An uncooperative selector is not an owned task. Never await its promise
    // at shutdown; the cancelled generation cannot publish a late decision.
    const owner = owners.get(key);
    const selected = owner && owner.controller !== this ? undefined : settled ? await this.tasks.get(key) : owner?.task;
    const task = foreignOperation(selected, ctx.sessionManager?.getSessionId()) ? undefined : selected;
    const unavailable = this.unavailable.has(key);
    // Park only a complete, un-aborted operation before releasing the mission
    // signal. An interrupted worker must be cancelled instead.
    if (!unavailable && !terminal.has(task?.state))
      await parkOperation(task).catch(() => stopOperations(task).catch(() => {}));
    else await stopOperations(task).catch(() => {});
    this.release(ctx, task);
    this.tasks.delete(key);
    this.unavailable.delete(key);
    this.campaigns.delete(key);
    this.checkoutConflicts.delete(key);
    this.selections.delete(key);
    this.nativeGoals.delete(key);
    this.blockingContinuations.delete(key);
    await parkMilestone(task);
    if (task && !unavailable && !terminal.has(task.state)) await persist(task);
  }

  goal_updated(event, ctx) {
    const key = this.session(ctx);
    if (event.goal?.status === "active") this.nativeGoals.set(key, event.goal);
    else this.nativeGoals.delete(key);
  }

  async session_stop(event, ctx) {
    if (await this.nativePlan(ctx)) return;
    if (ctx.agent?.kind !== "sub" && this.preparing(ctx)) {
      if (!this.startup.jobs.has(this.session(ctx))) return;
      if (!event.signal?.aborted && !["error","aborted"].includes(event.last_assistant_message?.stopReason))
        return this.startup.stop(this.session(ctx),event.signal);
      await this.startup.cancel(this.session(ctx));
      return;
    }
    if (ctx.agent?.kind === "sub" || this.unavailable.has(this.session(ctx))) return;
    let task;
    try {
      const verify = !event.signal?.aborted && !["error", "aborted"].includes(event.last_assistant_message?.stopReason);
      task = await this.taskFor(ctx, "", false, !!ctx.sessionManager, verify);
      if (!task && this.campaigns.has(this.session(ctx))) {
        const view = this.campaigns.get(this.session(ctx));
        await showCampaign(ctx, view);
        return await planningTurn(ctx, view.decision, event);
      }
      if (!task) throw new Error("session has no recorded task baseline");
      const waiting = waitReason(task);
      if (waiting) return await recordVerdict(task, waiting);
      if (interrupted(task, event)) {
        await stopOperations(task);
        return await outcome(task, ctx);
      }
      await restoreCompletedOperation(task, this.signal(ctx, event.signal), ctx.sessionManager?.getSessionId());
      if (task.lastOperation?.status === "INTERRUPTED" && !task.lastOperation.collected) {
        task.state = "INCOMPLETE";
        task.last = {status:"NOT VERIFIED", operation:{id:task.lastOperation.id,state:"INTERRUPTED"},
          reason:"Worker interrupted. Start a fresh verification operation explicitly."};
        return await outcome(task, ctx);
      }
      const job = activeOperation(task);
      if (job) {
        return await this.collectAtStop(task, ctx, event, job);
      }
      if (task.state === "VERIFIED" && task.lastOperation?.collected &&
          task.lastOperation.report?.receipt === task.last?.receipt &&
          await reusableReceipt(task, task.last, this.signal(ctx, event.signal)))
        return await recordVerdict(task);
      const report = await this.finalEvidence(task, this.signal(ctx, event.signal));
      if (!report) return await this.scheduleVerification(task, ctx, event);
      task.last = report;
      if (!task.receipts.includes(task.last.receipt)) task.receipts.push(task.last.receipt);
      if (!exhausted(task) && !event.signal?.aborted &&
          task.last.failures?.some(check => check.name === "verification interrupted" &&
            /time slice/i.test(check.reason ?? ""))) {
        task.longGate = true;
        return await this.scheduleVerification(task, ctx, event);
      }
      if (interrupted(task, event)) return await outcome(task, ctx);
      if (task.last.status === "PASS") return await this.acceptVerification(task, ctx, this.signal(ctx, event.signal));
      return await this.correction(task, event, ctx);
    } catch (error) {
      await this.failStop(task, ctx, event, error);
    } finally {
      await this.releaseTerminal(task, ctx);
    }
  }

  async releaseTerminal(task, ctx) {
    if (!task || this.tasks.get(this.session(ctx)) !== task || !terminal.has(task.state)) return;
    await stopOperations(task).catch(() => {});
    this.release(ctx, task);
    await parkMilestone(task);
  }

  async acceptVerification(task, ctx, signal) {
    const scope = task.last.receiptScope?.kind;
    if (!task.route?.readOnly && (scope === "BASELINE_CAPTURE" ||
        scope === "UNCHANGED_CHECKOUT" && !task.last.executedRequiredChecks)) {
      task.state = "INCOMPLETE";
      task.blocker = `${scope} is not evidence of an implemented change.`;
      return outcome(task, ctx);
    }
    if (task.last.verifiedBytes) task.lastVerifiedBytes = task.last.verifiedBytes;
    if (task.refactor) await completeMilestone(task, task.last);
    if (task.refactorFinal) await commitMission(task, task.last);
    if (task.refactor && task.autonomous) return this.afterMilestone(task, ctx, signal);
    task.state = "VERIFIED";
    return outcome(task, ctx);
  }

  async afterMilestone(task, ctx, signal) {
    task.state = "RECOVERING";
    await outcome(task, ctx);
    const next = await advanceMission(this, task, ctx, "Verified milestone " + task.refactor.id, signal);
    if (!this.campaigns.has(this.session(ctx))) return { decision: "block", reason: next };
  }

  async collectAtStop(task, ctx, event, job) {
    const ms = Math.max(1, Math.min(12000, timeLeft(task)));
    const window = AbortSignal.timeout(Math.floor(ms));
    const signal = this.signal(ctx, event.signal ? AbortSignal.any([event.signal, window]) : window);
    const report = await verifierOperation(this, task, ctx, {op:"collect", id:job.id}, signal, undefined, Math.min(ms, 4000));
    if (report.operation?.state === "PENDING") {
      if (interrupted(task, event)) { await stopOperations(task); return outcome(task, ctx); }
      task.state = "PENDING";
      task.last = {status:"NOT VERIFIED", operation:report.operation, reason:report.next};
      await outcome(task, ctx);
      this.wakeCampaign(task, ctx, job);
      return;
    }
    if (report.next && !operatorWait(task)) return {decision:"block", reason:report.next};
  }

  wakeCampaign(task, ctx, job) {
    const key = this.session(ctx);
    // dl-omp already owns the collect/next-prompt loop. Only one driver may deliver that handoff.
    if (ctx.mode === "rpc" && process.env.DL_OPERATION_COLLECTOR === "supervisor") return;
    if (!["rpc","tui"].includes(ctx.mode) || !this.pi.sendMessage || !task.autonomous ||
        !(task.refactor || task.refactorFinal) || !job.session || job.session !== key) return;
    const collect = () => this.collectSettled(task, ctx, job, key);
    onOperationSettled(task, job.id, collect)?.catch(error => ctx.ui?.notify?.("Verification handoff failed: " + error.message, "error"));
  }

  async collectSettled(task, ctx, job, key) {
    if (this.preparing(ctx)) return; // The admitted turn now owns collection at stop.
    if (owners.get(key)?.task !== task || this.session(ctx) !== key || task.state !== "PENDING" ||
        task.lastOperation?.collected || task.lastOperation?.id !== job.id) return;
    const signal = this.signal(ctx);
    try {
      const reason = exhausted(task);
      if (reason) return await this.pauseForBudget(task, ctx, reason);
      // The worker has settled. Validate once under the mission's own limits,
      // not a short stop-hook timeout. Only an actionable handoff wakes OMP.
      const report = await verifierOperation(this, task, ctx, {op:"collect", id:job.id}, signal);
      if (report.operation?.state === "PENDING") return !signal?.aborted;
      if (report.next && !operatorWait(task)) await this.deliverHandoff(task, ctx, key, report.next);
    } catch (error) {
      if (owners.get(key)?.task === task && !signal?.aborted && !terminal.has(task.state))
        await this.failStop(task, ctx, {signal}, error);
    } finally {
      await this.releaseTerminal(task, ctx);
    }
  }

  async deliverHandoff(task, ctx, key, next) {
    if (this.preparing(ctx)) return;
    const owner = owners.get(key)?.task;
    if (!owner || this.session(ctx) !== key || exhausted(owner) || terminal.has(owner.state)) return;
    const campaign = task.refactor?.campaign ?? task.missionId;
    if (owner !== task && (!campaign || (owner.refactor?.campaign ?? owner.missionId) !== campaign)) return;
    const details = handoffDetails(task, owner, key, next);
    if (!details) return;
    await this.pi.sendMessage({customType:"deadlion.operation", attribution:"agent", display:false, content:next, details},
      {deliverAs:"nextTurn", triggerTurn:true});
  }

  async failStop(task, ctx, event, error) {
    if (task) {
      if (!["CANCELLED", "INCOMPLETE"].includes(task.state)) task.state = event.signal?.aborted ? "CANCELLED" : "INCOMPLETE";
      task.last = { status: "NOT VERIFIED", reason: error.message };
      await outcome(task, ctx);
    } else {
      await rejectPrompt(error, ctx);
    }
  }

  async scheduleVerification(task, ctx, event) {
    const kind = task.approved && !task.baselineReceipt && task.mode !== "Standard" ? "baseline" : "verification";
    const job = await startOperation(task, inner => this.fullCheck(task, inner, ctx, true), this.signal(ctx), kind,
      ctx.sessionManager?.getSessionId());
    return this.collectAtStop(task, ctx, event, job);
  }

  async finalEvidence(task, signal) {
    const previous = this.verified.get(task.id) ?? task.fullGate;
    this.verified.delete(task.id);
    delete task.fullGate;
    if (!exhausted(task) && await reusableReceipt(task, previous, signal)) return previous;
    if (!signal?.aborted && !exhausted(task) && (task.longGate || task.lastOperation?.state === "INTERRUPTED" ||
        await requiresLongOperation(task,signal))) {
      task.longGate=true;
      return;
    }
    return verify(task, signal, 20000, this.semanticProbe(task));
  }

  async collectSemantic(task, event, ctx) {
    const pending = this.pendingLsp.get(event.toolCallId);
    this.pendingLsp.delete(event.toolCallId);
    if (pending?.task === task.id && task.semgrepTools?.includes(event.toolName)) {
      const data = semgrepResult(event);
      const { source } = pending;
      if (data && source === await hashTree(task)) {
        task.semgrep = { source, data };
        await persist(task);
      }
    }
    const report = await observedDiagnostic(task, event, pending,
      () => this.diagnosticSnapshot(task, ctx), file => this.diagnosticFileIdentity(task, ctx, file));
    if (report) await this.recordDiagnostic(task, ctx, report);
  }

  diagnosticSnapshot(task, ctx) {
    const timeout = Math.min(500, timeLeft(task));
    if (timeout <= 0) return;
    return diagnosticSnapshotAttempt(task.root, this.signal(ctx), signal => hashTree(task, { timeout, signal }), timeout);
  }

  diagnosticFileIdentity(task, ctx, file) {
    const timeout = Math.min(500, timeLeft(task));
    if (timeout <= 0) return;
    return withLspDeadline(this.signal(ctx), timeout, signal => fileIdentity(task.root, file, signal)).catch(() => undefined);
  }

  async recordDiagnostic(task, ctx, report) {
    if (!saveDiagnostic(task, ctx.cwd, report)) return;
    this.verified.delete(task.id);
    await persist(task);
  }
  async correction(task, event, ctx) { return correction(this, task, event, ctx); }
  async context(event, ctx) {
    if (event.messages?.some(controlMessage) && (this.toolDriven || await this.nativePlan(ctx)))
      return {messages:event.messages.filter(m => !controlMessage(m))};
    if (!this.toolDriven) return recoveryContext(this, event, ctx);
  }
}

// The owner may edit only the registered plan of a released campaign; the
// replan action still has to validate and register those bytes.
async function planAmendment(event, view) {
  if (!["write", "edit"].includes(event.toolName)) return false;
  const paths = editPaths(event);
  const directory = view?.reference?.directory;
  if (paths.length !== 1 || !directory) return false;
  const current = await readable(campaignState(directory));
  if (!current || !["ACTIVE", "WAITING", "PAUSED"].includes(current.status) ||
      await readable(campaignReservation(directory))) return false;
  return resolve(current.root, current.path) === resolve(current.root, paths[0]);
}

export function registerPerformance(pi, { toolDriven }) {
  const controller = new EngineeringSession(pi, undefined, { toolDriven });
  registerVerifier(pi, controller);
  pi.on("context", controller.context.bind(controller));
  pi.on("session_shutdown", controller.session_shutdown.bind(controller));
  if (toolDriven) {
    // Observe only the exact command returned by characterize_imports.
    pi.on("tool_call", async (event, ctx) => {
      const task = controller.tasks.get(controller.session(ctx));
      if (task?.importCheck && event.toolName === "bash" && event.input?.command === task.importCheck.command)
        await startImportCheck(task, event, ctx).catch(() => {});
    });
    pi.on("tool_result", async (event, ctx) => {
      const task = controller.tasks.get(controller.session(ctx));
      if (task?.importCheck?.call && ctx.agent?.kind !== "sub")
        await captureImportCheck(task, event).catch(() => {});
    });
    commands(pi, controller.taskFor.bind(controller), controller.fullCheck.bind(controller), controller.transition.bind(controller),
      ctx => controller.campaigns.get(controller.session(ctx))?.text);
    return;
  }
  pi.on("before_agent_start", controller.before_agent_start.bind(controller));
  pi.on("goal_updated", controller.goal_updated.bind(controller));
  pi.on("tool_call", controller.tool_call.bind(controller));
  for (const event of ["user_bash","user_python"])
    pi.on(event,(input,ctx) => controller.preparing(ctx) ? refusedCommand(input) : undefined);
  pi.on("before_subagent_spawn", controller.before_subagent_spawn.bind(controller));
  pi.on("tool_result", controller.tool_result.bind(controller));
  pi.on("turn_end", controller.turn_end.bind(controller));
  pi.on("agent_end", controller.agent_end.bind(controller));
  pi.on("session_stop", controller.session_stop.bind(controller));
  commands(pi, controller.taskFor.bind(controller), controller.fullCheck.bind(controller), controller.transition.bind(controller),
    ctx => controller.campaigns.get(controller.session(ctx))?.text, ctx => controller.preparing(ctx) && preparing);
}

export default function performance(pi) {
  registerPerformance(pi, {
    toolDriven: process.env.DL_OPERATION_COLLECTOR !== "supervisor" && process.env.DL_OMP_MANAGED_SESSION !== "1",
  });
}
