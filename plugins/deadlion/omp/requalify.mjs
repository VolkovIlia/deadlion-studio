import { readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { approvalHash, changes, digest, integrationFingerprint, inventory, persist, read, snapshot, stateHome, verificationContext } from './evidence.mjs';
import { pinnedInputs, protectedInputChanges } from './input-diff.mjs';
import { design } from './design.mjs';
import { chargeAnalysis, exhausted, operationTimeout, timeLeft } from './execution.mjs';
import { projectPolicy } from './setup.mjs';
import { executablePath } from './blocker-inputs.mjs';
import { qualifyCampaignPython } from './python-requalification.mjs';
import { operatorFailure } from './approval-wait.mjs';

const runningIntegration = integrationFingerprint().catch(() => null);

export function requalificationDigest(task, observed, changedInputs) {
  return digest(JSON.stringify({ task: task.id, baseline: task.baselineHash, previous: pinnedInputs(task.tools),
    observed: pinnedInputs(observed), integration: observed.integration, protected: observed.protected,
    approvedCommands: observed.approvedCommands, protectedArtifacts: observed.protectedArtifacts,
    changedInputs: [...changedInputs].sort() }));
}

class VerificationInputChanged extends Error {}

async function checkRequalificationBaseline(task, options) {
  const baseline = await read(join(task.directory, 'baseline.json'));
  if (baseline.root !== task.root || digest(JSON.stringify(baseline)) !== task.baselineHash)
    throw new Error('baseline receipt changed');
  const checkout = await snapshot(task.cwd, options);
  if (checkout.git !== baseline.git || checkout.root !== baseline.root) throw new Error('workspace identity changed');
  const guarded = [...task.policy.protectedPaths ?? [], ...task.policy.verificationInputs ?? []];
  if (!guarded.length) return;
  const altered = changes(baseline, checkout).filter(path => guarded.some(name => name === path || path.startsWith(name + '/')));
  if (altered.length) throw new VerificationInputChanged('Protected verification input changed: ' + altered.join(', '));
}

function reviseTools(task, observed, revision) {
  task.originalTools ??= task.tools;
  (task.inputRevisions ??= []).push({before:task.tools, after:observed, at:Date.now(), ...revision});
  task.tools = observed;
  delete task.fullGate;
  delete task.baselineReceipt;
  delete task.contractEvidence;
  delete task.semgrep;
  for (const item of Object.values(task.semantic ?? {})) {
    if (item.status === 'FAIL') item.required = true;
    delete item.sourceHash;
  }
}

export async function requalify(controller, task, key, challenge, confirmCurrent) {
  if (!task) throw new Error('No engineering task to requalify');
  if (controller.active.has(key) && !confirmCurrent) throw new Error('Stop the active turn before requalifying');
  if (!challenge) throw new Error('Provide the requalification digest reported by the failed verification');
  const observed = await inventory(task.root, task.policy);
  const before = task.tools.inputs ?? {}, after = observed.inputs ?? {};
  const changedInputs = [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter(path => JSON.stringify(before[path]) !== JSON.stringify(after[path]));
  const protectedInputs = protectedInputChanges(task.tools, observed, changedInputs);
  if (protectedInputs.length) throw new Error('Protected verification input changed: ' + protectedInputs.join(', '));
  if (task.policyFile && task.policyHash !== digest(await readFile(task.policyFile))) throw new Error('operator policy changed');
  if (task.approved && task.approvalHash !== await approvalHash(task)) throw new Error('approved fixtures changed');
  const expected = requalificationDigest(task, observed, changedInputs);
  if (expected !== challenge) throw new Error('Requalification challenge is stale. Review current verifier inputs before using /deadlion requalify ' + expected);
  await checkRequalificationBaseline(task);
  if (confirmCurrent) await confirmCurrent();
  reviseTools(task, observed, {changedInputs, cause:'operator requalification'});
  delete task.blocker;
  controller.verified.delete(task.id);
  if (task.state === 'AWAITING_APPROVAL') task.state = 'INITIALIZED';
  task.designIssue = await design(task);
  await persist(task);
  return `${task.id} · requalified ${changedInputs.length} verification inputs`;
}

export function boundRefusal(task, report, evidence) {
  return !["PASS", "CANCELLED"].includes(evidence.status) && report.status === evidence.status &&
    report.receiptHash === digest(JSON.stringify(evidence)) && evidence.task === task.id &&
    evidence.baselineHash === task.baselineHash && evidence.verificationContext === verificationContext(task) &&
    JSON.stringify(evidence.policy) === JSON.stringify(task.policy);
}

// Shared guard for new gates and historical approval waits.
export async function observeInputs(task, options) {
  const tools = await inventory(task.root, task.policy, options);
  if (tools.integration !== await runningIntegration) {
    const error = new Error("Deadlion verifier changed on disk. Continue engineering work and restart OMP in the same session for fresh verification.");
    error.restartRequired = true;
    throw error;
  }
  if (task.approved && task.approvalHash !== await approvalHash(task, options)) throw new VerificationInputChanged("approved fixtures changed");
  if (task.policyFile && task.policyHash !== digest(await readFile(task.policyFile)))
    throw new VerificationInputChanged("operator policy changed");
  if (!task.policyFile && (task.policy.testsScope || task.policy.setupApproval &&
      task.policy.setupApproval !== (await projectPolicy(task.root, stateHome(), options)).setupApproval))
    throw new VerificationInputChanged("Project setup or approved test scope changed. Review /deadlion setup and start a new task.");
  if (task.policy.semgrepConfig && task.semgrepConfigHash !== digest(await readFile(task.policy.semgrepConfig)))
    throw new VerificationInputChanged("Semgrep configuration changed");
  return tools;
}

// A missing, operator-approved executable may be replaced by the interpreter a
// freshly authorized setup names, provided the check's argv and scope stay the
// same. This rewrites only the live task's policy and pinned tools; the operator
// file remains immutable.
export async function repinApprovedCommand(task, tools, options) {
  if (!task?.refactor || !task.policy || !tools) return;
  const policy = await projectPolicy(task.root, stateHome(), options);
  const candidates = [...(policy?.checks ?? [])];
  // The engineering policy may be the operator authority for this task even when
  // the setup store is empty. Read the same file the task was created under.
  const policyFile = task.policyFile ?? process.env.DL_ENGINEERING_POLICY;
  if (policyFile) {
    try {
      const current = JSON.parse(await readFile(policyFile, 'utf8'));
      candidates.push(...(current.checks ?? []));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const unique = [...new Map(candidates.filter(c => Array.isArray(c.argv) && c.argv.length)
    .map(c => [c.name + '\0' + c.argv.join('\0'), c])).values()];
  if (!unique.length) return;
  const named = new Set(candidates.map(c => c.argv[0]));
  const missing = (task.tools?.approvedCommands ?? []).filter(row => row.path &&
    (!Object.hasOwn(tools.inputs ?? {}, row.path) || !named.has(row.command) && !named.has(row.path)));
  if (!missing.length) return;
  const checks = [...(task.policy.checks ?? [])];
  const inputs = { ...(tools.inputs ?? {}) };
  const approved = [...(tools.approvedCommands ?? [])];
  const protectedPaths = [...(tools.protected ?? [])];
  const replaced = [];
  for (const row of missing) {
    const old = row.path;
    const target = checks.find(c => c.argv?.[0] === old);
    if (!target) continue;
    let chosen;
    for (const command of unique) {
      const path = executablePath(command.argv[0], task.root);
      if (!path || path === old) continue;
      const merged = { ...task.policy, checks: [...checks, command] };
      const fresh = await inventory(task.root, merged, options);
      if (!fresh.inputs?.[path]) continue;
      chosen = { path, identity: fresh.inputs[path] };
      break;
    }
    if (!chosen) return;
    for (const check of checks)
      if (check.argv?.[0] === old) check.argv = [chosen.path, ...check.argv.slice(1)];
    inputs[chosen.path] = chosen.identity;
    delete inputs[old];
    for (const entry of approved)
      if (entry.path === old) { entry.path = chosen.path; entry.command = chosen.path; }
    if (!approved.some(entry => entry.path === chosen.path))
      approved.push({ command: chosen.path, cwd: task.root, path: chosen.path });
    for (let i = 0; i < protectedPaths.length; i++)
      if (protectedPaths[i] === old) protectedPaths[i] = chosen.path;
    replaced.push({ old, new: chosen.path });
  }
  if (!replaced.length) return;
  const after = { ...tools, inputs, approvedCommands: approved,
    protected: [...new Set(protectedPaths)] };
  reviseTools(task, after, { cause: "operator-approved verifier command repinned",
    changedInputs: replaced.map(row => row.old), baselineHash: task.baselineHash, proof: replaced });
  task.policy = { ...task.policy, checks };
  await persist(task);
  return after;
}

export async function adoptCampaignPython(task, observed, options, refusal) {
  const before = task.tools;
  const proof = await qualifyCampaignPython(task, observed, options);
  if (!proof) return false;
  await checkRequalificationBaseline(task, options);
  const fresh = await observeInputs(task, options);
  if (before !== task.tools || JSON.stringify(fresh) !== JSON.stringify(observed) ||
      (refusal && (task.last !== refusal || task.state !== "AWAITING_APPROVAL"))) return false;
  options?.signal?.throwIfAborted();
  reviseTools(task, observed, {cause:"autonomous campaign Python requalification", proof,
    changedInputs:[], baselineHash:task.baselineHash, previousRefusal:refusal?.receiptHash});
  if (refusal) {
    task.state = "INITIALIZED";
    delete task.last;
    delete task.blocker;
  }
  await persist(task);
  return true;
}

async function externalRecoveryTools(root) {
  if (executablePath("python3", root) !== "/usr/bin/python3") return false;
  const inside = path => path === root || path.startsWith(root + "/");
  for (const name of ["omp", "git"]) {
    const path = executablePath(name, root);
    if (path && (inside(path) || inside(await realpath(path)))) return false;
  }
  return true;
}

async function sealedApproval(task, report) {
  if (task.state !== "AWAITING_APPROVAL" || !task.autonomous || !task.refactor || !report?.receipt ||
      report.failures?.length !== 1 || !task.receipts?.includes(report.receipt) ||
      dirname(report.receipt) !== task.directory) return false;
  const failure = operatorFailure(report);
  if (!failure || failure.status !== "NOT VERIFIED" || failure.restartRequired) return false;
  const evidence = await read(report.receipt);
  return boundRefusal(task, report, evidence) && evidence.checks?.length === 1 &&
    evidence.checks[0].requalification === failure.requalification;
}

// Only the owning reservation calls this for a durable wait. The digest names
// historical evidence, not authority to accept today's toolchain.
export async function resumeQualifiedPython(task, signal) {
  const report = task.last;
  if (!await sealedApproval(task, report)) return false;
  if (signal?.aborted || exhausted(task) || !await externalRecoveryTools(task.root)) return false;
  const started = Date.now();
  const timeout = Math.min(operationTimeout(task), timeLeft(task, started), 2 ** 31 - 1);
  if (timeout <= 0) return false;
  const deadline = AbortSignal.timeout(timeout);
  const options = {signal:signal ? AbortSignal.any([signal, deadline]) : deadline, timeout};
  try {
    return await adoptCampaignPython(task, await observeInputs(task, options), options, report);
  } catch (error) {
    if (error instanceof VerificationInputChanged && !options.signal.aborted) return false;
    throw error;
  } finally {
    if (task.analysisMs != null) {
      chargeAnalysis(task, started);
      await persist(task);
    }
  }
}
