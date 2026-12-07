import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { digest, effectivePolicy, save, toolIdentity, verificationContext } from './evidence.mjs';
import { gateFindings, scalingSummary } from './diagnostics.mjs';
import { coverageFor } from './coverage.mjs';
import { rememberContractEvidence } from './contract-reuse.mjs';
import { publishFunctionalReceipt } from './functional-receipts.mjs';

// Distinguish an unchanged-checkout workload verification from completion of a
// changed implementation mission. A no-diff PASS must not be read as mission proof.
export function verificationKind(task, source, paths) {
  return !source ? "UNAVAILABLE" : paths.length ? "CHANGED_SCOPE" :
    task.baselineCapture ? "BASELINE_CAPTURE" : "UNCHANGED_CHECKOUT";
}

export async function receiptFor(task, checks, area, source, workspaceHash, started, tools, verifiedBytes, stableInputs) {
  // An operator-authorized SLOC growth is a recorded engineering decision, not
  // a blocker: the check stays INCONCLUSIVE with growthAuthorized in the receipt.
  const failures = checks.filter(c => !["PASS", "WARNING", "NOT APPLICABLE"].includes(c.status) &&
    !(c.name === "structural ratchet" && Number.isFinite(c.data?.growthAuthorized)));
  // Unqualified inputs invalidate even a FAIL from a command that already ran.
  const status = failures.find(c => c.status === "CANCELLED")?.status ??
    failures.find(c => c.requalification || c.restartRequired)?.status ?? failures[0]?.status ?? "PASS";
  const receipt = join(task.directory, "gate-" + randomUUID() + ".json");
  const paths = area.map(row => row.path);
  const coverage = coverageFor(area, checks);
  const coveredPaths = [], uncoveredPaths = [];
  for (const row of coverage) (row.status === "VERIFIED" ? coveredPaths : uncoveredPaths).push(row.path);
  // Count actual approved commands, not derived findings, cached/borrowed receipts or a no-contract discovery.
  const executedRequiredChecks = checks.filter(c => c.executed && !c.reusedEvidence && c.status !== "NOT APPLICABLE" &&
    (c.name.startsWith("plan: ") || ["functional tests", "performance contract", "trusted profile"].includes(c.name) ||
      c.name === "approved contracts" && c.data?.contracts?.length)).length;
  const receiptScope = { kind: verificationKind(task, source, paths),
    mission: task.refactor?.campaign ?? task.missionId ?? task.id, task: task.id,
    baselineHash: task.baselineHash, changedPaths: paths, executedRequiredChecks };
  const claims = checks.flatMap(check => check.data?.claims ?? []);
  const evidence = { version: 2, task: task.id, baseline: task.base, baselineHash: task.baselineHash,
    verificationContext: verificationContext(task), effectivePolicy: await effectivePolicy(task),
    policySource: task.policySource ?? (task.policyFile ? "operator file" : task.policy.setupApproval ? "approved setup" : "none"),
    policyRevisions: task.policyRevisions ?? [], route: task.route, policy: task.policy, toolIdentity: tools && toolIdentity(tools), runtime: tools?.omp, source, workspaceHash, verifiedBytes, paths, checks, status,
    inputRevisions: task.inputRevisions ?? [], claims, receiptScope, stableInputs,
    integration: { baseline: task.tools.integration, verified: tools?.integration },
    coverage, diagnostics: gateFindings(checks, task.root),
    elapsedMs: Date.now() - started };
  const receiptHash = digest(JSON.stringify(evidence));
  await save(receipt, evidence);
  await rememberContractEvidence(task,evidence,receipt,receiptHash);
  await publishFunctionalReceipt(task, evidence, receipt, receiptHash);
  const scaling = checks.flatMap(c => (c.data?.contracts ?? [c.data]).map(scalingSummary).filter(Boolean)).slice(0, 2);
  return { receipt, receiptHash, status, paths, source, verifiedBytes, elapsedMs: evidence.elapsedMs, scaling, claims, receiptScope,
    executedRequiredChecks, coveredPaths, uncoveredPaths,
    confirmed: checks.filter(c => c.status === "PASS").map(c => c.name), deficits: checkDeficits(failures),
    receiptNotes: checks.filter(c => c.name === "functional receipt unavailable").map(c => c.reason),
    failures: failures.map(c => ({ name:c.name, status:c.status, missing:c.missing?.slice(0, 8), restartRequired:c.restartRequired,
      requalification:c.requalification,
      reason:String(c.reason ?? c.output ?? c.data?.reason ?? "").slice(0, 360),
      ...(c.data?.failureKind && c.data.failureKind !== "TEST_ASSERTION" && {failureKind:c.data.failureKind, stage:c.data.stage,
        errno:c.data.errno, leg:c.data.leg}),
      ...(stableInputs && c.failureKind === "TEST_ASSERTION" && {failureKind:c.failureKind}),
      ...(c.data?.status === "PERFORMANCE REGRESSION" && {measuredRegression:true}) })) };
}

function checkDeficits(failures) {
  const deficits = {};
  for (const { name, data } of failures) {
    for (const item of data?.violations ?? []) {
      if (Number.isFinite(item.value) && Number.isFinite(item.limit))
        deficits[name + " " + item.name] = item.value - Math.max(item.limit, item.baseline ?? 0);
    }
    for (const [metric, budget] of Object.entries(data?.budgets ?? {})) {
      const observed = data.metrics?.[metric];
      if (Number.isFinite(observed) && observed > budget) deficits[name + " " + metric] = observed - budget;
    }
  }
  return deficits;
}
