import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { approvalHash, changes, digest, inventory, persist, read, snapshot } from './evidence.mjs';
import { protectedInputChanges } from './input-diff.mjs';
import { requalificationDigest } from './gate.mjs';
import { design } from './design.mjs';

export async function requalify(controller, task, key, challenge) {
  if (!task) throw new Error('No engineering task to requalify');
  if (controller.active.has(key)) throw new Error('Stop the active turn before requalifying');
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
  const baseline = await read(join(task.directory, 'baseline.json'));
  if (baseline.root !== task.root || digest(JSON.stringify(baseline)) !== task.baselineHash) throw new Error('baseline receipt changed');
  const checkout = await snapshot(task.cwd);
  const guarded = [...task.policy.protectedPaths ?? [], ...task.policy.verificationInputs ?? []];
  const altered = changes(baseline, checkout).filter(path => guarded.some(name => name === path || path.startsWith(name + '/')));
  if (altered.length) throw new Error('Protected verification input changed: ' + altered.join(', '));
  task.originalTools ??= task.tools;
  (task.inputRevisions ??= []).push({before:task.tools, after:observed, changedInputs, cause:'operator requalification', at:Date.now()});
  task.tools = observed;
  delete task.fullGate;
  delete task.baselineReceipt;
  delete task.contractEvidence;
  delete task.blocker;
  delete task.semgrep;
  controller.verified.delete(task.id);
  for (const item of Object.values(task.semantic ?? {})) {
    if (item.status === 'FAIL') item.required = true;
    delete item.sourceHash;
  }
  if (task.state === 'AWAITING_APPROVAL') task.state = 'INITIALIZED';
  task.designIssue = await design(task);
  await persist(task);
  return `${task.id} · requalified ${changedInputs.length} verification inputs`;
}
