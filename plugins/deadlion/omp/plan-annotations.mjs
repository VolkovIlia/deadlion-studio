import { randomUUID } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { contains } from './coverage.mjs';
import { changes, digest, inventory, persist, read, snapshot } from './evidence.mjs';
import { saveDurable } from './candidate-bundle.mjs';
import { checkpoint, reservation } from './refactor-state.mjs';
import { activeOperation } from './operations.mjs';
import { exhausted } from './execution.mjs';
import { execute } from './process.mjs';
import { protectedInputChanges } from './input-diff.mjs';

// Match every registered line, in order. Never use the parsed DAG as a proxy
// for the goal, unknown fields, or existing prose (all can be parser-invisible).
const checkbox = /^- \[[ xX]\] done\r?$/;
const fence = /^ {0,3}(`{3,}|~{3,})/;
function plainNote(line) {
  return /^[\p{L}\p{N}]/u.test(line) && !/^[\w-]+\s*:|^\d+[.)]\s|[\x00-\x1f\x7f]|[<>]|```|~~~/u.test(line);
}

function noteBlock(lines, start, end, preceding, following) {
  if (start === end) return true;
  // A continuation of Goal, a field, or a paragraph isn't a separate note.
  if (preceding && lines[start].trim() && !checkbox.test(preceding)) return false;
  if (following && lines[end - 1].trim() && !checkbox.test(following)) return false;
  let prose = false;
  for (let i = start; i < end; i++) {
    const line = lines[i].replace(/\r$/, '');
    if (!line) continue;
    if (!plainNote(line)) return false;
    prose = true;
  }
  return prose;
}

function literalFence(line, openFence) {
  const delimiter = fence.exec(line)?.[1];
  if (!openFence) return delimiter;
  if (delimiter?.startsWith(openFence) && line.trim() === delimiter) return;
  return openFence;
}

function sameLine(expected, actual, progress) {
  if (expected === actual) return true;
  return progress && checkbox.test(expected) && checkbox.test(actual) && actual.endsWith('\r') === expected.endsWith('\r');
}

export function annotationOnly(before, after) {
  if (before === after || /\r(?!\n)/.test(after)) return false;
  const lines = after.split('\n');
  let cursor = 0, preceding, fenced, milestone = false;
  for (const expected of before.split('\n')) {
    const start = cursor;
    while (cursor < lines.length && !sameLine(expected, lines[cursor], !fenced && milestone)) cursor++;
    if (cursor === lines.length || (fenced && cursor !== start)) return false;
    if (!noteBlock(lines, start, cursor, preceding, expected)) return false;
    cursor++;
    fenced = literalFence(expected, fenced);
    if (!fenced && /^#{1,3} /.test(expected)) milestone = /^### [A-Z][0-9]+:/.test(expected);
    preceding = expected;
  }
  return (!fenced || cursor === lines.length) && noteBlock(lines, cursor, lines.length, preceding);
}

function protectedInput(task, path) {
  const absolute = join(task.root, path);
  const protectedPaths = [...task.policy.protectedPaths ?? [], ...task.policy.verificationInputs ?? []];
  return protectedPaths.some(p => contains(p, path)) || task.tools.protected?.includes(absolute) ||
    [task.contract, task.policyFile, task.policy.semgrepConfig].includes(absolute);
}

const indexEntry = (tree, path) => JSON.stringify(tree.files[path]?.[0] ?? null);

function assertOwnedChanges(current, task, baseline, tree) {
  if (!tree.git || tree.root !== baseline.root || tree.base !== baseline.base || baseline.base !== task.base)
    throw new Error('Checkout moved before plan annotation recovery');
  for (const path of changes(baseline, tree)) {
    if (indexEntry(tree, path) !== indexEntry(baseline, path))
      throw new Error('Index changed before plan annotation recovery: ' + path);
    if (protectedInput(task, path))
      throw new Error('Protected verification input changed: ' + path);
    if (path !== current.path && !task.refactor.step.scope.some(p => contains(p, path)))
      throw new Error('Unowned checkout edit before plan annotation recovery: ' + path);
  }
}

async function restorePlan(task, current, identity, signal) {
  const helper = fileURLToPath(new URL('restore_plan.py', import.meta.url));
  const revision = join(task.refactor.directory, 'plans', current.revision + '.json');
  const replaced = await execute(['python3', '-I', helper, identity.full, revision, identity.observed,
    digest(current.text), String(identity.mode)], { cwd: task.root, signal });
  if (replaced.code !== 0) throw new Error(replaced.stderr.trim().split('\n').at(-1) || 'Plan recovery failed');
}

function pending(task, current) {
  const job = task.lastOperation;
  return activeOperation(task) || (!job?.collected && ['PENDING', 'COMPLETE'].includes(job?.status)) ||
    Object.values(current.reapplied ?? {}).some(row => row.status !== 'APPLIED');
}

async function assertPinnedInputs(task, signal) {
  if (task.policyFile && digest(await readFile(task.policyFile)) !== task.policyHash)
    throw new Error('Operator policy changed before plan annotation recovery');
  const live = await inventory(task.root, task.policy, {signal});
  const old = task.tools.inputs, now = live.inputs;
  const changed = [...new Set([...Object.keys(old), ...Object.keys(now)])]
    .filter(p => JSON.stringify(old[p]) !== JSON.stringify(now[p]));
  if (protectedInputChanges(task.tools, live, changed).length)
    throw new Error('Protected verification input changed before plan annotation recovery');
  if (!Object.hasOwn(task, 'checkoutBranch')) return;
  const branch = await execute(['git', 'symbolic-ref', '-q', 'HEAD'], {cwd:task.root, signal});
  if (branch.code > 1 || (branch.code === 0 ? branch.stdout.trim() : null) !== task.checkoutBranch)
    throw new Error('Checkout branch changed before plan annotation recovery');
}

function matchesFile(entry, mode, hash) {
  return !entry || entry[1]?.[0] === mode && entry[1][1] === hash;
}

async function planIdentity(current, task, spec, signal) {
  const { directory } = task.refactor;
  const pinned = await read(join(directory, 'plans', current.revision + '.json'));
  if (pinned.text !== current.text || pinned.path !== current.path || pinned.planHash !== current.planHash)
    throw new Error('Registered plan does not match its revision');
  const baseline = await checkpoint(directory, current);
  const tree = await snapshot(task.root, {signal});
  assertOwnedChanges(current, task, baseline, tree);
  const full = join(task.root, current.path), info = await lstat(full);
  if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o7000) || protectedInput(task, current.path))
    throw new Error('Protected or unsafe plan file: ' + current.path);
  const observed = digest(spec.text), target = baseline.files[current.path], live = tree.files[current.path];
  // An ignored, registered plan has no tree entry. Its private revision still
  // binds the exact original text; preserve its live mode and never stage it.
  if (!matchesFile(target, info.mode, digest(pinned.text)) || !matchesFile(live, info.mode, observed) ||
      observed !== digest(await readFile(full)))
    throw new Error('Plan or checkout identity changed before recovery');
  await assertPinnedInputs(task, signal);
  return {full, mode:info.mode, observed};
}

// Called only after a locked owner, attempt, revision and checkpoint match.
export async function recoverAnnotations(current, task, active, spec, signal) {
  if (!/\.md$/i.test(current.path) || spec.planHash !== current.planHash || !annotationOnly(current.text, spec.text)) return false;
  if (pending(task, current) || exhausted(task) || ['AWAITING_APPROVAL', 'AWAITING_RESTART', 'CANCELLED'].includes(task.state)) return false;
  const identity = await planIdentity(current, task, spec, signal);
  const { directory } = task.refactor, token = randomUUID();
  await saveDurable(join(task.directory, 'plan-annotations', token + '.json'), { path: current.path, task: task.id,
    revision: current.revision, checkpoint: current.checkpoint, sha256: identity.observed, text: spec.text });
  // Persist the freshness fence BEFORE restoring anything. A crash cannot
  // resurrect a reusable PASS just because the old checkout digest reappears.
  await saveDurable(reservation(directory), { ...active, annotationRecovery: token });
  task.refactor.annotationRecovery = token;
  delete task.fullGate;
  delete task.contractEvidence;
  delete task.lastVerifiedBytes;
  task.last = { status:'NOT VERIFIED', reason:'Plan annotations archived; a fresh milestone gate is required' };
  await persist(task);
  await restorePlan(task, current, identity, signal);
  return true;
}
