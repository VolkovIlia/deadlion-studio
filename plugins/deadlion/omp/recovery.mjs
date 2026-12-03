import { digest, persist } from "./evidence.mjs";

const actions = {
  IMPLEMENTATION: ["CORRECT", "DECOMPOSE"],
  VERIFICATION: ["INVESTIGATE", "REPLACE"],
  PERFORMANCE_REGRESSION: ["RECONSIDER", "REPLACE"],
  BENCHMARK_SETUP: ["INVESTIGATE", "DEFER"],
  ARCHITECTURE: ["RECONSIDER", "DECOMPOSE"],
  TOOL: ["INVESTIGATE", "DEFER"],
  ENVIRONMENT: ["INVESTIGATE", "DEFER"],
  PLANNING: ["REPLAN", "DECOMPOSE"],
  RESOURCE: ["VERIFY_WITH_TOOL", "DEFER"],
};

const guidance = {
  CORRECT: "Locate the defect and run the focused check.",
  DECOMPOSE: "Split the failing change into independently verifiable steps.",
  RECONSIDER: "Review complexity, ownership, allocations and the workload. Identify the rejected assumption.",
  REPLACE: "Use a different algorithm, representation or engineering approach supported by the evidence.",
  INVESTIGATE: "Find the root cause and check for an approved way to resolve it. Preserve the oracle.",
  REPLAN: "Review remaining dependencies and decompose or reorder technical work within approved requirements.",
  VERIFY_WITH_TOOL: "Use deadlion_verify action=operation op=start, then collect its id for a longer check. Preserve the existing budget and required evidence.",
  DEFER: "Record the blocker and continue an independent milestone if the verified checkout permits it.",
};

function category(failure) {
  const { name = "", reason = "" } = failure;
  if (failure.failureKind === "INFRASTRUCTURE" ||
      /EDQUOT|ENOSPC|disk quota exceeded|no space left on device/i.test(reason)) return "ENVIRONMENT";
  if (failure.failureKind === "BENCHMARK_INPUT" ||
      /expected regular relative input file:|missing (?:or undeclared )?executable:/i.test(reason))
    return "BENCHMARK_SETUP";
  if (failure.measuredRegression === true) return "PERFORMANCE_REGRESSION";
  if (/timeout|time slice|output limit/i.test(reason)) return "RESOURCE";
  if (/ENOENT|not found|not installed|unavailable|failed to spawn/i.test(reason)) return "TOOL";
  if (/permission denied|ECONNREFUSED|sandbox|dependency unavailable/i.test(reason)) return "ENVIRONMENT";
  if (/performance regression|exceed|resource limit/i.test(reason) || /profile|contract|scaling|algorithmic disposition/.test(name))
    return "PERFORMANCE_REGRESSION";
  if (/structural ratchet|dl-size|dl-budget/.test(name)) return "ARCHITECTURE";
  if (/design|milestone|required constraints|functional verification/.test(name)) return "PLANNING";
  return /lsp|analy[sz]e/.test(name) ? "IMPLEMENTATION" : "VERIFICATION";
}

function distinguish(failure) {
  const reason = failure.reason ?? "";
  return reason.replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, "<id>")
    .replace(/\b\d+(?:\.\d+)?(?:ms|s)?\b/g, "#").replace(/\s+/g, " ").trim().slice(0, 240);
}

function observeProgress(report, history) {
  const best = structuredClone(history.best ?? { confirmed: [], deficits: {} });
  const confirmed = new Set(best.confirmed);
  let progress = false;
  for (const check of report.confirmed ?? []) {
    if (!confirmed.has(check)) progress = true;
    confirmed.add(check);
  }
  best.confirmed = [...confirmed];
  for (const [name, value] of Object.entries(report.deficits ?? {})) {
    const prior = best.deficits[name] ?? Infinity;
    if (value >= prior) continue;
    if (Number.isFinite(prior)) progress = true;
    best.deficits[name] = value;
  }
  return { progress, best };
}

export function recoveryDecision(task, report, { dispatch = true } = {}) {
  const failures = report.failures?.length ? report.failures : [{ name: "verification", reason: report.reason }];
  const primary = failures.find(f => f.name !== "verification interrupted") ?? failures[0];
  const cause = category(primary);
  const signature = digest(JSON.stringify(failures.map(f => [f.name, f.status, distinguish(f)]).sort()));
  const history = task.recovery ??= { recent: [], occurrences: {} };
  const previous = history.recent.at(-1);
  const observed = observeProgress(report, history);
  const progress = observed.progress && !!previous;
  const repeatedState = previous?.source === report.source && previous?.signature === signature;
  const cycle = history.recent.slice(-3).some((entry, index, last) =>
    index < last.length - 1 && entry.source && entry.source === report.source && entry.signature === signature);
  const occurrences = history.occurrences[signature] ?? 0;
  const [initial, alternative] = actions[cause];
  const strategy = progress || occurrences === 0 ? initial : occurrences === 1 ? alternative : "DEFER";
  const record = { cause, strategy, signature, source: report.source, receipt: report.receipt,
    reason: primary.reason || primary.name, confirmed: report.confirmed, deficits: report.deficits,
    progress: Boolean(progress), repeatedState, cycle, best: observed.best };
  history.lastDecision = record;
  if (dispatch) recordRecovery(history, record);
  return record;
}

function recordRecovery(history, record) {
  const { best, ...dispatched } = record;
  history.best = best;
  history.recent = [...history.recent.slice(-7), dispatched];
  if (!Object.hasOwn(history.occurrences, record.signature) && Object.keys(history.occurrences).length >= 64)
    delete history.occurrences[Object.keys(history.occurrences)[0]];
  const occurrences = history.occurrences[record.signature] ?? 0;
  history.occurrences[record.signature] = record.progress ? 1 : occurrences + 1;
}

export async function recoveryContext(controller, event, ctx) {
  if (ctx.agent?.kind === "sub") return;
  const key = controller.session(ctx);
  const task = await controller.tasks.get(key);
  const pending = task?.recovery?.pending;
  if (!pending) return;
  const job = task.lastOperation;
  const fromOperation = job?.collected && job.task === task.id && job.session === key &&
    job.report?.receipt === pending.record.receipt && task.last?.receipt === pending.record.receipt;
  if (!event.messages?.some(message => message.role === "custom" && message.content === pending.message &&
      (message.customType === "session-stop-continuation" || fromOperation && message.customType === "deadlion.operation"))) return;
  await dispatchRecovery(controller, task, key, pending);
}

export async function dispatchRecovery(controller, task, key, pending) {
  const entry = controller.blockingContinuations.get(key);
  const count = entry?.task === task.id ? entry.count : 0;
  controller.blockingContinuations.set(key, { task: task.id, count: pending.record.progress ? 0 : count + 1 });
  recordRecovery(task.recovery, pending.record);
  task.corrections++;
  delete task.recovery.pending;
  await persist(task);
}

export function recoveryMessage(task, record) {
  const goal = task.goal ? ` Goal: ${task.goal.slice(0, 240)}.` : "";
  const receipts = task.last.failures?.some(check => check.missing?.length) ?
    " If an independent scoped run already passed here, attach its receipt with deadlion_verify action import_receipt." : "";
  const artifacts = task.last.failures?.some(check => check.missing?.some(row =>
    row.reason?.includes("artifact check"))) ?
    " Request operator /deadlion policy propose <JSON array> and /deadlion policy approve <challenge> for exact artifact checks; never reset the baseline or self-authorize a checker." : "";
  const lsp = task.last.failures?.find(check => check.name.startsWith("lsp "));
  const semantic = lsp ? ` Run native lsp action diagnostics for ${lsp.name.slice(4)}, resolve any errors and run deadlion_verify in this session.` : "";
  const setup = record.cause === "BENCHMARK_SETUP" ?
    " No regression is established by a preparation failure. Supply the missing baseline/candidate input through the approved artifact or contract path; do not execute an unapproved build string or weaken the oracle." : "";
  const growth = task.last.failures?.some(check => check.name.startsWith("algorithmic disposition ")) ?
    " Inspect the recorded growth witness, state cardinality and worst-case recurrence. Replace the algorithm or request an explicit operator-approved bounded-workload contract. A passing functional test or cache annotation is not proof; do not disable the analyzer. For bounded input domains, dl-scale-plan can propose a grid from operator-supplied caps and budgets; storage risks require peak-memory evidence as well as work." : "";
  return `Deadlion ${task.last.status} · ${record.cause} · ${record.strategy}. ${record.reason.slice(0, 250)}. ` +
    guidance[record.strategy] + semantic + setup + growth + receipts + artifacts + goal + (record.receipt ? " Receipt: " + record.receipt : "");
}

export function recoveryContinuation(message, key, continuations, taskId, progress) {
  const entry = continuations.get(key);
  const count = entry?.task === taskId && !progress ? entry.count : 0;
  if (count >= 8) return;
  return { decision: "block", reason: message };
}
