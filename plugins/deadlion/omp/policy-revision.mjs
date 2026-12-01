import { digest, inventory, persist, snapshot, validatePolicy } from "./evidence.mjs";
import { pinnedInputs } from "./input-diff.mjs";
import { verifyToolInputs } from "./gate.mjs";

const modes = ["Standard", "Performance", "Research", "Evolution"];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Only additive artifact checks; not a general permission or policy editor.
export function additivePolicy(task, additions, files) {
  if (!Array.isArray(additions) || !additions.length ||
      additions.some(check => check?.type !== "artifact"))
    throw new Error("Provide a nonempty JSON array of artifact checks");
  for (const check of additions) {
    if (!Array.isArray(check.scope) || check.scope.some(path => !Object.hasOwn(files, path) || files[path]?.[1] == null))
      throw new Error("Additional artifact checks require exact existing artifact paths");
  }
  const policy = { ...task.policy, checks: [...task.policy.checks ?? [], ...additions] };
  validatePolicy(policy, modes, files);
  return policy;
}

export function policyChallenge(task, proposal) {
  return digest(JSON.stringify({ task: task.id, baseline: task.baselineHash,
    before: task.policy, proposal }));
}

function requirePinnedCommands(policy, observed, count) {
  // All new executable commands must resolve during proposal and approval.
  // Never authorize an absent program that can later be supplied by the agent.
  const commands = (observed.approvedCommands ?? []).slice(-count);
  if (commands.length !== count || commands.some((item, index) =>
      item.command !== policy.checks.at(-count + index).argv[0] || !item.path ||
      !Object.hasOwn(observed.inputs ?? {}, item.path)))
    throw new Error("Every additional artifact command must be installed and pinned");
}

function ensureExistingInputs(before, after) {
  for (const [path, value] of Object.entries(before.inputs ?? {}))
    if (!same(value, after.inputs?.[path])) throw new Error("Existing approved input changed: " + path);
  if (!same(pinnedInputs(before).tools, pinnedInputs(after).tools) ||
      before.core !== after.core || before.integration !== after.integration)
    throw new Error("Verifier/toolchain changed; requalify before approving checks");
}

export async function reviseArtifactPolicy(task, value) {
  if (!task || task.refactor || task.refactorFinal)
    throw new Error("An existing standalone task is required; campaign policy changes need separate review");
  const [action] = value.split(/\s+/, 1);
  const arg = value.slice(action.length).trim();
  const previous = await verifyToolInputs(task, {});
  const tree = await snapshot(task.cwd);
  const source = digest(JSON.stringify(tree));
  if (action === "propose") {
    const additions = JSON.parse(arg);
    const policy = additivePolicy(task, additions, tree.files);
    const observed = await inventory(task.root, policy);
    ensureExistingInputs(previous, observed);
    requirePinnedCommands(policy, observed, additions.length);
    const proposal = { additions, source, tools: observed };
    task.policyProposal = proposal;
    await persist(task);
    return JSON.stringify({ additions, source, tools: observed, challenge: policyChallenge(task, proposal) });
  }
  if (action !== "approve") throw new Error("Use policy propose <JSON array> or policy approve <challenge>");
  const proposal = task.policyProposal;
  if (!proposal || arg !== policyChallenge(task, proposal) || proposal.source !== source)
    throw new Error("Policy proposal is missing or stale");
  const policy = additivePolicy(task, proposal.additions, tree.files);
  const observed = await inventory(task.root, policy);
  ensureExistingInputs(previous, observed);
  requirePinnedCommands(policy, observed, proposal.additions.length);
  if (!same(observed, proposal.tools)) throw new Error("Proposed verification inputs changed");
  if (digest(JSON.stringify(await snapshot(task.cwd))) !== source) throw new Error("Checkout changed during approval");
  task.policyRevisions = [...task.policyRevisions ?? [], {
    before: task.policy, after: policy, beforeTools: task.tools, afterTools: observed,
    challenge: arg, at: Date.now(), baseline: task.baselineHash,
    previousReceipt: task.last?.receipt, previousReceiptHash: task.last?.receiptHash
  }];
  task.policy = policy;
  task.tools = observed;
  task.policySource = "operator-approved additions";
  delete task.policyProposal;
  delete task.fullGate;
  delete task.contractEvidence;
  // A prior PASS is not a verdict under the newly approved policy.
  task.state = "INCOMPLETE";
  task.last = {status:"NOT VERIFIED", reason:"New artifact checks require verification in this same task"};
  for (const item of Object.values(task.semantic ?? {})) {
    if (item.status === "FAIL") item.required = true;
    delete item.sourceHash;
  }
  delete task.semgrep;
  await persist(task);
  return "Artifact checks approved for existing task " + task.id;
}
