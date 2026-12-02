import { randomUUID } from "node:crypto";
import { commands } from "./commands.mjs";
import { mkdir, readFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { approvalHash, changes, contractChallenge, digest, effectivePolicy, freezeInputs, incremental, inventory, openTask, persist, read,
  restoreTask, resumeTask, save, scripts, snapshot, stateHome } from "./evidence.mjs";
import { editPaths, feedback } from "./diagnostics.mjs";
import { execute } from "./process.mjs";
import { diagnosticRequest, diagnostics, hover, observedDiagnostic, saveDiagnostic } from "./lsp.mjs";
import { design, permitsDesignTool } from "./design.mjs";
import { semgrepResult } from "./semgrep.mjs";
import { requalificationDigest, verify, verifyToolInputs } from "./gate.mjs";
import { protectedInputChanges } from "./input-diff.mjs";
import { reviseArtifactPolicy } from "./policy-revision.mjs";
import { lifecycleContext } from "./omp-compat.mjs";
import { authorizeRefactorTool, bindMilestone, completeMilestone, milestonePrompt, refactorCommand } from "./refactor.mjs";
import { activateMilestone, loadReservedTask, parkMilestone, saveMissionBudget } from "./refactor-state.mjs";
import { acknowledgeCheckout, interrupted, movedCheckout, needsNewTask, observeVerifiedCommit, outcome, rejectPrompt, resolveTaskInput, resumeInput, showTaskStatus } from "./task-input.mjs";
import { budgetStatus, chargeAnalysis, chargeTokens, exhausted, limit, migrateExecution, timeLeft, updateBudget } from "./execution.mjs";
import { recoveryContext } from "./recovery.mjs";
import { correction } from "./correction.mjs";
import { advanceMission, commitMission } from "./mission.mjs";
import { collectVerificationOperation, hashTree, measureBaseline, registerVerifier, requiresLongOperation, reusableReceipt } from "./task-verification.mjs";
import { activeOperation, parkOperation, restoreCompletedOperation, startOperation, stopOperations } from "./operations.mjs";
import { captureImportCheck, startImportCheck } from "./import-evidence.mjs";
// Across OMP factory instances, share only unambiguous parent identities.
const owners = new Map();
const delegates = new WeakMap();
function locateParent(ctx) {
  const matches = [...owners.values()].filter(o => o.agent === ctx.agent.parentId && (o.cwd === ctx.cwd || o.task.refactor));
  return matches.length === 1 ? matches[0].task : undefined;
}
const entry = "deadlion.engineering.task", transitionEntry = "deadlion.engineering.transition";
const terminal = new Set(["VERIFIED", "BLOCKED", "AWAITING_APPROVAL", "AWAITING_RESTART", "CANCELLED", "INCOMPLETE"]);
export class EngineeringSession {
  constructor(pi) { this.pi = pi; }
  tasks = new Map();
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

  async taskFor(ctx, prompt = "", newRequest = false, existingOnly = false) {
    const key = this.session(ctx);
    if (!newRequest && !existingOnly && this.unavailable.has(key)) return;
    const prior = this.tasks.get(key);
    const recorded = newRequest && ctx.sessionManager?.getBranch().filter(e =>
      e.type === "custom" && e.customType === transitionEntry).at(-1);
    const selection = newRequest ? this.selections.get(key) ?? recorded?.data?.command : undefined;
    if (selection) {
      this.selections.delete(key);
      this.pi.appendEntry?.(transitionEntry, { command: null });
    }
    const pending = this.loadTask(ctx, { prior, selection, newRequest, existingOnly, prompt });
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

  async loadTask(ctx, { prior, selection, newRequest, existingOnly, prompt }) {
    const transition = selection?.split(" ", 1)[0];
    if (transition === "recover") return this.resumeReserved(ctx, selection.slice(8));
    const interactive = newRequest && ctx.mode === "tui";
    const task = await prior ?? await restoreTask(ctx, entry, { allowMoved: interactive });
    if (existingOnly) return task;
    const milestone = ["milestone", "campaign"].includes(transition) ? selection.split(" ")[1] : undefined;
    const input = resolveTaskInput(task, ctx, selection, newRequest);
    const nativeGoal = this.nativeGoals.get(this.session(ctx));
    const moved = newRequest && task ?
      await movedCheckout(task) : { revision: "", external: [] };
    if (moved.external.length && task && selection !== "new" && task.state !== "VERIFIED" && !milestone) {
      throw Object.assign(new Error("Checkout moved during unfinished mission. Review the changes, then explicitly /deadlion resume or /deadlion new; original baseline retained."),
        { checkoutConflict: true, taskId: task.id, revision:moved.revision, paths:moved.external });
    }
    if (needsNewTask(task, { milestone, selection, newRequest, nativeGoal }) || moved.external.length) {
      if (task?.refactor && !terminal.has(task.state))
        throw new Error("Stop or finish the active refactoring milestone before starting another task");
      if (task) { await stopOperations(task); this.release(ctx, task); }
      const created = await this.createTask(ctx, prompt, milestone, transition === "campaign");
      if (task && moved.external.length) {
        // Only a completed task or an explicit new request may be replaced
        // after a checkout move. Previous receipts stay with the old task.
        created.supersedes = { task: task.id, baselineHash: task.baselineHash, base: task.base,
          revision: moved.revision, reason: "checkout moved", paths: moved.external.slice(0, 40), at: Date.now() };
        await persist(created);
        ctx.ui?.notify?.(`Deadlion: checkout moved since task ${task.id}; started ${created.id} with a fresh baseline. ` +
          "The previous baseline and receipts are retained.", "info");
      }
      return created;
    }
    return resumeInput(task, input, { newRequest, terminal, nativeGoal });
  }

  async resumeReserved(ctx, id) {
    const task = migrateExecution(await loadReservedTask(ctx, join(stateHome(), id), id));
    resumeTask(task, "resume");
    await activateMilestone(ctx, task);
    this.rememberTask(task);
    return task;
  }

  async createTask(ctx, prompt, milestone, autonomous = false, signal = this.signal(ctx)) {
    const created = await openTask(ctx, prompt);
    if (milestone) {
      created.autonomous = autonomous;
      created.refactor = await bindMilestone(ctx, milestone, created, signal);
      await persist(created);
    }
    this.rememberTask(created);
    return created;
  }

  rememberTask(task) { this.pi.appendEntry?.(entry, { directory: task.directory, id: task.id }); }
  release(ctx, task) {
    const key = this.session(ctx);
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
    this.active.get(key)?.abort();
    this.active.delete(key);
    owners.delete(key);
    if (!task) return;
    this.lastScan.delete(task.id);
    this.verified.delete(task.id);
    this.seen.delete(task.id);
    delegates.delete(task);
    for (const [id, pending] of this.pendingLsp) if (pending.task === task.id) this.pendingLsp.delete(id);
  }

  async transition(command, ctx) {
    const key = this.session(ctx);
    if (command === "refactor" || command.startsWith("refactor ")) {
      const current = await this.taskFor(ctx, "", false, true);
      if (activeOperation(current)) throw new Error("Collect or cancel the pending verification operation first");
      const check = async task => {
        task.enforcement = lifecycleContext(this.pi, ctx);
        return verify(task, this.signal(ctx), Infinity, this.semanticProbe(task));
      };
      return refactorCommand(command, ctx, check, value => this.select(key, value), verifyToolInputs, this.signal(ctx));
    }
    const task = await this.taskFor(ctx, "", false, true);
    if (activeOperation(task ?? {}) && command !== "stop") throw new Error("Collect or cancel the pending verification operation first");
    if (command === "budget" || command.startsWith("budget ")) return this.changeBudget(task, key, command);
    if (command.startsWith("requalify ")) return this.requalify(task, key, command.slice("requalify ".length).trim());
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

  // Operator-only: a reviewed tool or configuration change replaces the pinned
  // inputs while the original baseline and every earlier receipt stay intact.
  async requalify(task, key, challenge) {
    if (!task) throw new Error("No engineering task to requalify");
    if (this.active.has(key)) throw new Error("Stop the active turn before requalifying");
    if (!challenge) throw new Error("Provide the requalification digest reported by the failed verification");
    const observed = await inventory(task.root, task.policy);
    const before = task.tools.inputs ?? {};
    const after = observed.inputs ?? {};
    const changedInputs = [...new Set([...Object.keys(before), ...Object.keys(after)])]
      .filter(path => JSON.stringify(before[path]) !== JSON.stringify(after[path]));
    if (requalificationDigest(task, observed, changedInputs) !== challenge)
      throw new Error("Requalification challenge is stale. Verify again for the current digest.");
    const protectedInputs = protectedInputChanges(task.tools, observed, changedInputs);
    if (protectedInputs.length)
      throw new Error("Protected verification input changed: " + protectedInputs.join(", "));
    if (task.policyFile && task.policyHash !== digest(await readFile(task.policyFile)))
      throw new Error("operator policy changed");
    if (task.approved && task.approvalHash !== await approvalHash(task)) throw new Error("approved fixtures changed");
    const baseline = await read(join(task.directory, "baseline.json"));
    if (baseline.root !== task.root || digest(JSON.stringify(baseline)) !== task.baselineHash)
      throw new Error("baseline receipt changed");
    const checkout = await snapshot(task.cwd);
    const guardedPaths = [...task.policy.protectedPaths ?? [], ...task.policy.verificationInputs ?? []];
    const altered = changes(baseline, checkout).filter(path => guardedPaths.some(name => name === path || path.startsWith(name + "/")));
    if (altered.length) throw new Error("Protected verification input changed: " + altered.join(", "));
    task.originalTools ??= task.tools;
    task.inputRevisions = [...task.inputRevisions ?? [], { before: task.tools, after: observed, changedInputs,
      cause: "operator requalification", at: Date.now() }];
    task.tools = observed;
    delete task.fullGate;
    delete task.baselineReceipt;
    if (observed.core !== task.originalTools.core || observed.integration !== task.originalTools.integration)
      task.designIssue = await design(task);
    this.verified.delete(task.id);
    for (const item of Object.values(task.semantic ?? {})) {
      if (item.status === "FAIL") item.required = true;
      delete item.sourceHash;
    }
    delete task.semgrep;
    await persist(task);
    return `${task.id} · requalified ${changedInputs.length} verification inputs`;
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

  select(key, command) {
    this.selections.set(key, command);
    this.pi.appendEntry?.(transitionEntry, { command });
  }

  semanticProbe(task) { return this.pi.getActiveTools?.().includes("lsp") &&
    (task.policy.trustProject || task.policy.requireLsp || task.policy.native) ? diagnostics : undefined; }

  signal(ctx, signal) {
    const current = ctx && this.active.get(this.session(ctx))?.signal;
    return current && signal ? AbortSignal.any([current, signal]) : current ?? signal;
  }
  async fullCheck(task, signal, ctx, fromOperation = false) {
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
    if (baseline) return measureBaseline(task, signal);
    const report = await verify(task, signal, Infinity, this.semanticProbe(task));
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
    if (ctx.agent?.kind === "sub") return;
    const key = this.session(ctx);
    this.blockingContinuations.delete(key);
    this.unavailable.delete(key);
    this.checkoutConflicts.delete(key);
    showTaskStatus(ctx, "Deadlion: preparing request…");
    let task;
    try {
      const nativeGoal = this.nativeGoals.get(this.session(ctx));
      task = await this.taskFor(ctx, nativeGoal?.objective ?? event.prompt, true);
      if (nativeGoal && !task.nativeGoal) task.nativeGoal = nativeGoal.id;
      if (task.refactor) await activateMilestone(ctx, task);
      await this.prepareTask(task, ctx);
    } catch (error) {
      this.unavailable.add(key);
      if (error.checkoutConflict) {
        this.checkoutConflicts.set(key,error.message);
        // Stop an owned worker, but do not change the stored baseline or
        // accept a prior verdict. Leave the host's input lifecycle alone.
        const prior=task??await this.tasks.get(key);
        if (activeOperation(prior)) await stopOperations(prior).catch(()=>{});
      }
      this.release(ctx, task);
      return rejectPrompt(error, ctx, event.prompt);
    }
    const skills = task.mode === "Standard" ? "workflow, unix-design, build and verify" :
      "workflow, unix-design, decompose, write-plan, performance, build and verify";
    const policy = await effectivePolicy(task);
    return { message: { customType: "deadlion.policy", display: false,
      content: `Deadlion ${task.mode} (${task.kind}). Correctness, safety and approved resource limits take priority over simplicity. ` +
      `Use applicable ${skills} skills. Check algorithm, data structures, repeated work, allocations and invariants. ` +
      "Use the autonomous OMP workflow. Update technical plans yourself. Run deadlion_verify, resolve failures and deliver the verified result for review. " +
      `Effective policy: ${policy.source}, SHA256 ${policy.hash}; project policy ${policy.projectPolicy.status}. ` +
      (policy.projectPolicy.status === "INACTIVE" ? "Do not execute the discovered project policy without operator approval. " : "") +
      (task.designIssue ?? "Supply executable evidence.") + " " + milestonePrompt(task.refactor?.step) } };
  }

  async prepareTask(task, ctx) {
    delete task.blocker;
    const key = this.session(ctx);
    task.enforcement = lifecycleContext(this.pi, ctx);
    if (!this.active.has(key)) this.active.set(key, new AbortController());
    const generation = this.active.get(key);
    task.semgrepTools = this.pi.getActiveTools?.().filter(name => /semgrep/i.test(name)) ?? [];
    owners.set(this.session(ctx), { cwd: ctx.cwd, agent: ctx.agent?.id, task, ctx });
    clearTimeout(this.timers.get(key));
    const remaining = limit(task.deadline) - Date.now();
    if (remaining <= 2 ** 31 - 1) {
      const timer = setTimeout(async () => {
        if (this.active.get(key) !== generation || terminal.has(task.state)) return;
        generation.abort();
        await this.pauseForBudget(task, ctx, "wall-clock budget exhausted");
      }, Math.max(1, remaining));
      timer.unref();
      this.timers.set(key, timer);
    }
    await restoreCompletedOperation(task,generation.signal);
    task.designIssue = await design(task);
    task.state = task.designIssue ? "DESIGN" : "IMPLEMENTATION";
    await persist(task);
    showTaskStatus(ctx, "Deadlion: working…");
  }

  async tool_call(event, ctx) {
    const conflict=this.checkoutConflicts.get(this.session(ctx));
    if (conflict) {
      // Only native inspection is allowed until the operator resolves the
      // conflict. Arbitrary shell/eval and verifier calls are not read-only.
      if (["read","grep","find","ls"].includes(event.toolName)) return;
      return {block:true,reason:"Checkout review required. Conversation and read-only inspection remain available. "+conflict};
    }
    let task;
    try { task = ctx.agent?.kind === "sub" ? locateParent(ctx) : await this.taskFor(ctx); }
    catch (error) { return { additionalContext: "Deadlion verification unavailable: " + error.message }; }
    if (!task) return;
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
      const source = await this.diagnosticSnapshot(task, ctx);
      if (source) this.pendingLsp.set(event.toolCallId, { task: task.id, source, file: event.input.file });
    }
  }

  async before_subagent_spawn(event, ctx) {
    if (this.checkoutConflicts.has(this.session(ctx)))
      return {block:true,reason:"Checkout review required before delegating work"};
    const task = ctx.agent?.kind === "sub" ? locateParent(ctx) : await this.taskFor(ctx, "", false, true);
    if (!task?.refactor) return;
    const scopes = task.refactor.step.owners;
    if (!delegates.has(task)) delegates.set(task, new Set());
    const delegated = delegates.get(task);
    if (ctx.agent?.kind === "sub" || !Object.hasOwn(scopes, event.agent) || delegated.has(event.agent))
      return { block: true, reason: "Milestone requires a unique subagent with an assigned scope" };
    delegated.add(event.agent);
  }

  async tool_result(event, ctx) {
    const sub = ctx.agent?.kind === "sub";
    const task = sub ? locateParent(ctx) : await this.taskFor(ctx);
    if (!task) return;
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
    try { return await feedback(task, event, ctx, this.seen.get(task.id), this.semanticProbe(task) && hover, this.signal(ctx)); }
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
    if (this.unavailable.has(this.session(ctx))) return;
    const sub = ctx.agent?.kind === "sub";
    const task = sub ? locateParent(ctx) : await this.tasks.get(this.session(ctx));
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
    try { await outcome(task, ctx); } finally { ctx.abort?.(); }
  }

  async agent_end(event, ctx) {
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
    const task = await this.tasks.get(key);
    const unavailable = this.unavailable.has(key);
    // Park only a complete, un-aborted operation before releasing the mission
    // signal. An interrupted worker must be cancelled instead.
    if (!unavailable && !terminal.has(task?.state))
      await parkOperation(task).catch(() => stopOperations(task).catch(() => {}));
    else await stopOperations(task).catch(() => {});
    this.release(ctx, task);
    this.tasks.delete(key);
    this.unavailable.delete(key);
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
    if (ctx.agent?.kind === "sub" || this.unavailable.has(this.session(ctx))) return;
    let task;
    try {
      task = await this.taskFor(ctx, "", false, !!ctx.sessionManager);
      if (!task) throw new Error("session has no recorded task baseline");
      if (interrupted(task, event)) {
        await stopOperations(task);
        return await outcome(task, ctx);
      }
      const job = activeOperation(task);
      if (job) {
        if (job.status === "PENDING") return { decision: "block", reason: "Verification operation " + job.id +
          " is pending. Use deadlion_verify action=operation op=collect id=" + job.id +
          " (or cancel explicitly). Do not change files while it is active." };
        const report = await collectVerificationOperation(this, task, job.id, this.signal(ctx, event.signal), 0);
        if (report.operation?.state === "PENDING") {
          if (interrupted(task, event)) { await stopOperations(task); return await outcome(task, ctx); }
          return { decision: "block", reason: "Collection pending; retry deadlion_verify action=operation op=collect id=" + job.id };
        }
        if (report.purpose) return { decision: "block", reason: "Baseline operation collected; run deadlion_verify for the current candidate." };
        task.last = report;
      } else {
        const report = await this.finalEvidence(task, this.signal(ctx, event.signal));
        if (!report) return await this.scheduleVerification(task, ctx, "Full verification requires a longer operation");
        task.last = report;
      }
      if (!task.receipts.includes(task.last.receipt)) task.receipts.push(task.last.receipt);
      if (!exhausted(task) && !event.signal?.aborted &&
          task.last.failures?.some(check => check.name === "verification interrupted" &&
            /time slice/i.test(check.reason ?? ""))) {
        task.longGate = true;
        return await this.scheduleVerification(task, ctx, "Final hook slice elapsed");
      }
      if (interrupted(task, event)) return await outcome(task, ctx);
      if (task.last.status === "PASS") return await this.acceptVerification(task, ctx, this.signal(ctx, event.signal));
      return await this.correction(task, event, ctx);
    } catch (error) {
      await this.failStop(task, ctx, event, error);
    } finally {
      if (task && this.tasks.get(this.session(ctx)) === task && terminal.has(task.state)) {
        await stopOperations(task).catch(() => {});
        this.release(ctx, task);
        await parkMilestone(task);
      }
    }
  }

  async acceptVerification(task, ctx, signal) {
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
    if (next) return { decision: "block", reason: next };
    task.state = "INCOMPLETE";
    task.blocker = "No independent ready milestones. Deferred requirements remain open.";
    await outcome(task, ctx);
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

  async scheduleVerification(task, ctx, reason) {
    const kind = task.approved && !task.baselineReceipt && task.mode !== "Standard" ? "baseline" : "verification";
    const job = await startOperation(task, inner => this.fullCheck(task, inner, ctx, true), this.signal(ctx), kind);
    task.state = "RECOVERING";
    await outcome(task, ctx);
    return { decision:"block", reason:reason + "; full gate operation " + job.id +
      " started on the same task. Use deadlion_verify action=operation op=collect id=" + job.id + "." };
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
    const report = await observedDiagnostic(task, event, pending, () => this.diagnosticSnapshot(task, ctx));
    if (report) await this.recordDiagnostic(task, ctx, report);
  }

  diagnosticSnapshot(task, ctx) {
    return hashTree(task, { timeout: Math.min(3000, timeLeft(task)), signal: this.signal(ctx) }).catch(() => undefined);
  }

  async recordDiagnostic(task, ctx, report) {
    if (!saveDiagnostic(task, ctx.cwd, report)) return;
    this.verified.delete(task.id);
    await persist(task);
  }
  async correction(task, event, ctx) { return correction(this, task, event, ctx); }
}

export default function performance(pi) {
  const controller = new EngineeringSession(pi);
  registerVerifier(pi, controller);
  pi.on("context", (event, ctx) => recoveryContext(controller, event, ctx));
  pi.on("before_agent_start", controller.before_agent_start.bind(controller));
  pi.on("goal_updated", controller.goal_updated.bind(controller));
  pi.on("tool_call", controller.tool_call.bind(controller));
  pi.on("before_subagent_spawn", controller.before_subagent_spawn.bind(controller));
  pi.on("tool_result", controller.tool_result.bind(controller));
  pi.on("turn_end", controller.turn_end.bind(controller));
  pi.on("agent_end", controller.agent_end.bind(controller));
  pi.on("session_shutdown", controller.session_shutdown.bind(controller));
  pi.on("session_stop", controller.session_stop.bind(controller));
  commands(pi, controller.taskFor.bind(controller), controller.fullCheck.bind(controller), controller.transition.bind(controller));
}
