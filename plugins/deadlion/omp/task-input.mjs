import { digest, persist, read, resumeTask, save, snapshot } from './evidence.mjs';
import { exhausted } from './execution.mjs';
import { execute } from './process.mjs';

export function showTaskStatus(ctx, ...rows) {
  if (ctx.mode === 'tui') ctx.ui?.setWidget?.('deadlion', rows.length ? rows : undefined);
}

export async function outcome(task, ctx) {
  const restart = task.last?.failures?.find(check => check.restartRequired);
  const reason = task.blocker || restart?.reason || task.last?.failures?.[0]?.reason || task.last?.reason;
  const verified = task.state === 'VERIFIED';
  const subject = task.refactor ? 'Deadlion milestone ' + task.refactor.id : 'Deadlion';
  const verdict = task.last?.status === 'PASS' && !verified ? 'NOT VERIFIED' : task.last?.status;
  const summary = `${subject} ${task.state} · ${verdict ?? 'NOT VERIFIED'}`;
  if (verified) showTaskStatus(ctx);
  else showTaskStatus(ctx, summary, reason ?? 'See /deadlion report.');
  await persist(task);
  const automaticWait = task.state === 'PENDING' && task.autonomous && (task.refactor || task.refactorFinal);
  if (!automaticWait) ctx.ui?.notify([summary, reason, task.last?.receipt ?? task.directory].filter(Boolean).join('\n'),
    verified ? 'info' : 'warning');
  await recordVerdict(task, reason);
}

export async function recordVerdict(task, reason) {
  if (process.env.DL_VERDICT_FILE)
    await save(process.env.DL_VERDICT_FILE, { state: task.state, task: task.id, report: task.last,
      status: task.state === 'VERIFIED' ? 'VERIFIED' : 'NOT VERIFIED', externalAcceptance: 'NOT_RUN',
      mission: task.refactor?.campaign ?? task.missionId, milestone: task.refactor?.id,
      scope: task.refactor ? 'milestone' : 'mission', reason, receiptScope: task.last?.receiptScope });
}

export function resolveTaskInput(task, ctx, selection, newRequest) {
  if (!task || !newRequest) return { selection };
  const expired = exhausted(task);
  if (task.cwd !== ctx.cwd && selection !== 'new') throw new Error('Stored task does not match this OMP session');
  return { selection: selection ?? 'continue', expired };
}

export function interrupted(task, event) {
  if (task.state === 'INCOMPLETE' || task.state === 'CANCELLED') return true;
  const stop = event.last_assistant_message?.stopReason;
  if (stop === 'error') task.state = 'INCOMPLETE';
  else if (stop === 'aborted' || event.signal?.aborted) task.state = 'CANCELLED';
  else return false;
  return true;
}

export function needsNewTask(task, { milestone, selection, newRequest, nativeGoal }) {
  if (!task || milestone || selection === 'new') return true;
  if (["continue","resume"].includes(selection)) return false;
  return newRequest && task.state === 'VERIFIED' && (!nativeGoal || task.nativeGoal !== nativeGoal.id);
}

export function resumeInput(task, input, { newRequest, terminal, nativeGoal }) {
  if (newRequest && (input.expired || terminal.has(task.state))) {
    const sameGoal = nativeGoal && nativeGoal.id === task.nativeGoal;
    resumeTask(task, input.selection ?? (sameGoal ? 'continue' : undefined));
  }
  return task;
}

// A checkout that moved under a task (pull, rebase, branch switch) no longer
// matches the baseline it recorded. Paths the task itself committed stay in
// scope; anything else makes that baseline stale, and continuing would certify
// a tree the task never measured.
export function checkoutBytes(tree) {
  return digest(JSON.stringify(Object.keys(tree.files).sort().map(path => [path, tree.files[path][1]])));
}

const checkoutGit = (task, options) => (...args) =>
  execute(['git', ...args], {cwd:task.root, timeout:3000, ...options});
const isHash = value => /^[a-f0-9]{40,64}$/.test(value ?? "");

async function commitIdentity(git, revision) {
  if (!isHash(revision)) return;
  const parents = await git("rev-list", "--parents", "-n", "1", revision);
  const fields = parents.stdout.trim().split(/\s+/);
  const tree = await git("rev-parse", revision + "^{tree}");
  if (!parents.code && !tree.code && fields.length === 2 && fields[0] === revision)
    return {revision, parent:fields[1], tree:tree.stdout.trim()};
}

async function verifiedProof(task, report, historical = false) {
  if (report?.status !== "PASS" || !report.receipt || !report.receiptHash || !report.verifiedBytes) return;
  try {
    const evidence = await read(report.receipt);
    if (digest(JSON.stringify(evidence)) !== report.receiptHash ||
        evidence.task !== task.id || evidence.baselineHash !== task.baselineHash ||
        evidence.status !== "PASS" || evidence.source !== report.source ||
        evidence.verifiedBytes !== report.verifiedBytes ||
        ![task.policy,...(historical?(task.policyRevisions??[]).map(row=>row.before):[])]
          .some(policy=>JSON.stringify(evidence.policy)===JSON.stringify(policy))) return;
    return {receipt:report.receipt, receiptHash:report.receiptHash,
      source:report.source, verifiedBytes:report.verifiedBytes};
  } catch { return; }
}

async function branchMatches(task, git) {
  if (!Object.hasOwn(task, "checkoutBranch")) return true;
  const branch = await git("symbolic-ref", "-q", "HEAD");
  return (branch.code === 0 ? branch.stdout.trim() : null) === task.checkoutBranch;
}

async function provenHead(task, git) {
  let parent = task.base;
  for (const proof of task.commitProvenance ?? []) {
    const observed = await commitIdentity(git, proof.revision);
    if (!observed || observed.parent !== parent || observed.tree !== proof.tree ||
        proof.parent !== parent || proof.baselineHash !== task.baselineHash ||
        !await verifiedProof(task, {...proof,status:"PASS"},true)) return undefined;
    parent = proof.revision;
  }
  return parent;
}

// Bind a newly committed tree to actual approved bytes, never just path names
// or a shell command string. Multiple verified commits retain a durable chain.
// Unverified commits still require operator review; this is content provenance,
// not a claim about a human's or agent's authorship.
export async function observeVerifiedCommit(task, options = {}) {
  if (!task?.base || !task.lastVerifiedBytes) return false;
  const git = checkoutGit(task,options);
  const head = await git("rev-parse","--verify","HEAD");
  if (head.code) return false;
  const revision = head.stdout.trim();
  if (revision === (task.commitProvenance?.at(-1)?.revision ?? task.base)) return false;
  if (!await branchMatches(task,git)) return false;
  const parent = await provenHead(task,git);
  if (parent !== (task.commitProvenance?.at(-1)?.revision ?? task.base)) return false;
  const identity = await commitIdentity(git,revision);
  if (!identity || identity.parent !== parent) return false;
  const proof = await verifiedProof(task,task.last);
  if (!proof || proof.verifiedBytes !== task.lastVerifiedBytes ||
      proof.verifiedBytes !== checkoutBytes(await snapshot(task.cwd ?? task.root,options)) ||
      (await git("diff","--quiet","HEAD","--")).code !== 0 ||
      (await git("rev-parse","--verify","HEAD")).stdout.trim() !== revision ||
      !await branchMatches(task,git)) return false;
  task.commitProvenance = [...task.commitProvenance ?? [],
    {...identity,...proof,baselineHash:task.baselineHash,at:Date.now()}];
  await persist(task);
  return true;
}

// Operator acknowledgement is bound to the exact reviewed HEAD and branch.
// It is not a new baseline, a verification receipt or a claim of authorship.
export async function acknowledgeCheckout(task, options = {}) {
  if (!task?.base) return;
  const git = checkoutGit(task,options);
  const head = await git("rev-parse","--verify","HEAD");
  const revision = head.stdout.trim();
  if (head.code || !isHash(revision)) throw new Error("Cannot review an unresolved Git revision");
  const branch = await git("symbolic-ref","-q","HEAD");
  if (branch.code !== 0 && branch.code !== 1) throw new Error("Cannot review the current Git branch");
  const reviewed = { revision, branch:branch.code===0?branch.stdout.trim():null,
    baselineHash:task.baselineHash, at:Date.now() };
  const again = await git("rev-parse","--verify","HEAD");
  const branchAgain = await git("symbolic-ref","-q","HEAD");
  if (again.code || again.stdout.trim()!==revision ||
      branchAgain.code!==branch.code || branchAgain.stdout.trim()!==branch.stdout.trim())
    throw new Error("Checkout changed during operator review; review again");
  task.reviewedCheckout=reviewed;
  // A review is not acceptance of an earlier gate.
  delete task.fullGate;
  delete task.contractEvidence;
  await persist(task);
  return reviewed;
}

export async function movedCheckout(task, options = {}) {
  if (!task?.base) return {revision:"",external:[]};
  const git = checkoutGit(task,options);
  const head = await git("rev-parse","--verify","HEAD");
  const revision = head.code === 0 ? head.stdout.trim() : "";
  if (!revision) return {revision,external:["<unresolved Git revision>"]};
  const reviewed=task.reviewedCheckout;
  if (reviewed?.revision===revision && reviewed.baselineHash===task.baselineHash) {
    const branch=await git("symbolic-ref","-q","HEAD");
    if ((branch.code===0 || branch.code===1) &&
        (branch.code===0?branch.stdout.trim():null)===reviewed.branch)
      return {revision,external:[]};
  }
  if (!await branchMatches(task,git)) return {revision,external:["<checkout branch changed>"]};
  if (revision === task.base) return {revision,external:[]};
  if (await provenHead(task,git) === revision) return {revision,external:[]};
  if (await observeVerifiedCommit(task,options)) return {revision,external:[]};
  // Legacy tasks may only have a verified byte digest, without a receipt
  // ledger or branch identity. Never use that shortcut for a multi-commit move.
  const legacy = !Object.hasOwn(task,"checkoutBranch") && !task.commitProvenance?.length;
  const identity = await commitIdentity(git,revision);
  if (legacy && identity?.parent === task.base && task.lastVerifiedBytes &&
      task.lastVerifiedBytes === checkoutBytes(await snapshot(task.cwd ?? task.root, options)) &&
      (await git("diff","--quiet","HEAD","--")).code === 0)
    return {revision,external:[]};
  const diff = await git("diff","--no-renames","--name-only","-z",task.base,revision,"--");
  if (diff.code !== 0) return {revision,external:["<unresolved Git delta>"]};
  const external = diff.stdout.split("\0").filter(Boolean);
  return {revision,external:external.length ? external : ["<unverified Git revision>"]};
}

export async function rejectPrompt(error, ctx, prompt, mayAbort = () => true) {
  const reason = error.message;
  showTaskStatus(ctx, 'Deadlion · NOT VERIFIED', reason);
  try {
    if (process.env.DL_VERDICT_FILE) await save(process.env.DL_VERDICT_FILE, { state: 'INCOMPLETE', reason, task: error.taskId });
  } catch (failure) {
    ctx.ui?.notify("Could not record Deadlion verdict: " + failure.message, "warning");
  }
  // A checkout conflict suspends verification, not the chat composer.
  // Never abort a new conversation or restore its text over the editor.
  if (error.budget && !error.checkoutConflict && mayAbort()) {
    if (prompt && !ctx.ui?.getEditorText?.()) ctx.ui?.setEditorText?.(prompt);
    ctx.abort?.();
  }
  return { message: { customType: 'deadlion.unavailable', display: false,
    content: `Deadlion verification unavailable. ${reason} ` + (error.checkoutConflict ?
      "The original mission is retained. Conversation and read-only inspection are available. Do not edit, commit, run verification or start another mission until the operator explicitly reviews the checkout and uses /deadlion resume or /deadlion new." : "Continue authorized work using native OMP tools. Keep verification pending.") } };
}
