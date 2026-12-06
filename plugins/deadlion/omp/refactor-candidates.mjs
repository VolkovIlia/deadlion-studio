import { randomUUID } from "node:crypto";
import { chmod, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { campaignPolicyHash } from "./campaign-policy.mjs";
import { contains } from "./coverage.mjs";
import { changes, digest, read, save, snapshot } from "./evidence.mjs";
import { execute } from "./process.mjs";
import { executionSnapshot } from "./execution.mjs";
import { activeRefactor, checkpoint, optional, reservation, state, withCampaignLock } from "./refactor-state.mjs";
import { captureStructure, ensureStructuralBudget } from "./refactor-metrics.mjs";
import { applicationTarget, assertRestoreProgress, checkRestoreTemps, classifyCandidatePaths, loadCheckpointBytes,
  readBundle, replayMaterialization, saveCheckpointBytes, saveDurable, syncDirectory } from "./candidate-bundle.mjs";

export { applyCandidate, reconcileCheckpoint, reintegrateCandidates, retryCandidate };

const hash = value => digest(JSON.stringify(value));
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const uuid = /^[a-f0-9-]{36}$/;

async function reconcileCheckpoint(ctx) {
  const { directory, root, current } = await activeRefactor(ctx.cwd);
  if (!current) throw new Error("No active refactoring");
  return withCampaignLock(directory, async () => {
    if (await optional(reservation(directory))) throw new Error("Resolve the active milestone before reconciling");
    const entry = await read(state(directory));
    if (Object.values(entry.reapplied ?? {}).some(row => row.origin === "autonomous"))
      throw new Error("Resolve the autonomous candidate journal before reconciling");
    const original = await checkpoint(directory, entry);
    const checkout = await snapshot(root);
    // A commit rewrites the index identity without changing bytes. That is not
    // a candidate edit: advance the checkpoint, as before.
    if (!contentChanges(original, checkout).length) {
      entry.checkpoint = digest(JSON.stringify(checkout));
      entry.checkpointPath = "checkpoint-reconciled.json";
      await save(join(directory, entry.checkpointPath), checkout);
      await save(state(directory), entry);
      return "Checkpoint reconciled. The original baseline and milestone receipts were preserved.";
    }
    return restoreCheckpointPaths(directory, root, entry, original, checkout);
  });
}

// A released campaign may only run from its verified bytes. Recover each
// unverified path from the registered checkpoint (git HEAD for tracked bytes,
// deletion when the checkpoint has no entry); the registered plan stays for an
// explicit replan because it carries the owner's declaration revision.
function contentChanges(before, after) {
  return changes(before, after).filter(path =>
    JSON.stringify(before.files[path]?.[1]) !== JSON.stringify(after.files[path]?.[1]));
}

export async function restoreCheckpointPaths(directory, root, current, original, checkout) {
  const plan = current.path, restored = [];
  for (const path of contentChanges(original, checkout).filter(path => path !== plan)) {
    const target = join(root, path), pin = original.files[path];
    if (!pin) {
      await unlink(target).catch(error => { if (error.code !== "ENOENT") throw error; });
      restored.push({ path, action: "deleted" });
      continue;
    }
    const [mode, sha] = pin[1] ?? [];
    if (!Number.isInteger(mode) || (mode & 0o170000) !== 0o100000 || !/^[a-f0-9]{64}$/.test(sha ?? ""))
      throw new Error("Cannot restore a non-regular checkpoint entry: " + path);
    const shown = await execute(["git", "show", "HEAD:" + path], { cwd: root, maxBytes: 64 << 20 });
    const bytes = shown.code ? undefined : Buffer.from(shown.stdout, "utf8");
    if (!bytes || digest(bytes) !== sha)
      throw new Error("Checkpoint bytes are unavailable for " + path + "; no file was changed.");
    await writeFile(target, bytes, { mode: mode & 0o7777 });
    await chmod(target, mode & 0o7777);
    restored.push({ path, action: "restored" });
  }
  const after = await snapshot(root);
  const left = contentChanges(original, after).filter(path => path !== plan);
  if (left.length) throw new Error("Restore did not reproduce the checkpoint: " + left.join(", "));
  const planDiffers = contentChanges(original, after).includes(plan);
  // Absorb index-only identities of the restored bytes; a remaining plan edit is
  // documentation and stays flagged until the explicit replan registers it.
  current.checkpoint = digest(JSON.stringify(after));
  current.checkpointPath = "checkpoint-restored.json";
  await save(join(directory, current.checkpointPath), after);
  await save(state(directory), current);
  await save(join(directory, "recovery", randomUUID() + ".json"), { operation: "restore-checkpoint-paths",
    at: Date.now(), checkpoint: current.checkpoint, paths: restored });
  return planDiffers ?
    "Restored " + restored.length + " unverified path(s) to the verified checkpoint. The registered plan differs; " +
      "run deadlion_verify action=replan to register the plan edit." :
    "Restored " + restored.length + " unverified path(s). The checkout matches the verified checkpoint.";
}

async function candidateBundle(ctx, value) {
  const { root, directory, current } = await activeRefactor(ctx.cwd);
  if (!current) throw new Error("No active refactoring");
  const entries = Object.entries(current.candidates ?? {}).flatMap(([id, bundles]) => bundles.map(path => [id, path]));
  if (!value) return { root, directory, current, entries };
  const matches = entries.filter(([id, path]) => path === value || basename(path).startsWith(value) || id === value);
  if (!matches.length) throw new Error("Unknown preserved candidate");
  if (matches.length !== 1) throw new Error("Ambiguous candidate; specify its exact bundle ID");
  const [id, path] = matches[0];
  return loadCandidate(root,directory,current,id,path);
}

async function loadCandidate(root, directory, current, id, path) {
  const { manifest, blobs } = await readBundle(path);
  if (!manifest.base || digest(JSON.stringify(manifest.base)) !== manifest.checkpoint)
    throw new Error("Preserved candidate does not record its verified base");
  const step = current.steps[id];
  if (!step) throw new Error("Preserved candidate references an unknown milestone");
  const outside = manifest.paths.filter(item => !step.scope.some(scope => contains(scope, item)));
  if (outside.length)
    throw new Error("Preserved candidate is outside milestone " + id + " scope: " + outside.join(", "));
  return { root, directory, current, id, path, manifest, blobs };
}

async function reintegrateCandidates(ctx, value) {
  const resolved = await candidateBundle(ctx, value);
  if (resolved.entries)
    return resolved.entries.map(([id, path]) => `${id} ${path}`).join("\n") || "No preserved candidates.";
  const { root, manifest } = resolved;
  const plan = classifyCandidatePaths(manifest.base,manifest.candidate,await snapshot(root),manifest.paths);
  return JSON.stringify({ candidate: basename(resolved.path), milestone: resolved.id, plan, applied: false });
}

async function applyCandidate(ctx, value) {
  const workspace = await activeRefactor(ctx.cwd);
  return withCampaignLock(workspace.directory, async () => {
    const resolved = await candidateBundle(ctx, value);
    const { directory, current, id, path } = resolved;
    if (await optional(reservation(directory))) throw new Error("Resolve the active milestone reservation first");
    const pending = current.reapplied?.[id];
    if (pending?.status === "PENDING" && pending.bundle === path && pending.origin !== "autonomous")
      return resumeApplication(resolved);
    await beginApplication(resolved,{origin:"manual"});
    return resumeApplication(resolved);
  });
}

function applicationPlan(before, manifest) {
  const plan = classifyCandidatePaths(manifest.base,manifest.candidate,before,manifest.paths);
  const conflicts = plan.filter(row => row.status === "CONFLICT").map(row => row.path);
  if (conflicts.length) throw new Error("Candidate conflicts with the checkpoint: " + conflicts.join(", "));
  return plan.filter(row => row.status === "APPLICABLE").map(row => row.path);
}

async function applicationBaseline({root,directory,current,id}, backup, before, automatic, signal) {
  const origin = await read(join((await read(join(directory,"global.json"))).baselineTask,"task.json"));
  const meter = { ...origin, ...current.execution };
  const previous = meter.analysisMs;
  const scope = current.steps[id].scope;
  let structure;
  try {
    structure = await captureStructure(meter,signal,automatic ? scope : undefined);
  } finally {
    current.execution = executionSnapshot(meter);
    if (automatic && previous !== meter.analysisMs) await saveDurable(state(directory),current);
  }
  if (automatic) ensureStructuralBudget(meter,signal);
  if (hash(await snapshot(root,{signal})) !== current.checkpoint)
    throw new Error("Checkout changed while measuring candidate baseline");
  await saveCheckpointBytes(backup,root,before,scope);
  await saveDurable(join(backup,"structural-baseline.json"),structure);
  await syncDirectory(dirname(backup));
  return hash(structure);
}

async function beginApplication(resolved, identity, signal) {
  const {root,directory,current,id,path,manifest} = resolved;
  if (Object.keys(current.reapplied ?? {}).length) throw new Error("Resolve the pending candidate before applying another");
  if (current.milestones?.[id] !== "DEFERRED") throw new Error("Only a deferred milestone candidate can be applied");
  if (hash(await snapshot(root,{signal})) !== current.checkpoint)
    throw new Error("Checkout changed since the checkpoint; reconcile first");
  const before = await checkpoint(directory,current);
  const applicable = applicationPlan(before,manifest);
  const target = applicationTarget(before,manifest.candidate,applicable);
  const entries = manifest.entries.filter(entry => applicable.includes(entry.path));
  const token = randomUUID();
  const backup = join(directory,"reapplications",token);
  const structureHash = await applicationBaseline(resolved,backup,before,identity.origin === "autonomous",signal);
  await checkRestoreTemps(root,entries,token);
  if (identity.origin === "autonomous") ensureStructuralBudget(current.execution,signal);
  current.reapplied = { [id]: { ...identity, directory:backup, checkpoint:current.checkpoint,
    bundle:path, manifestHash:hash(manifest), paths:manifest.paths,
    applicable, target:hash(target), token, structureHash, status:"PENDING" } };
  await saveDurable(state(directory),current);
}

function applicationIdentity(current) {
  return { origin:"autonomous", campaign:current.id, revision:current.revision,
    planHash:current.planHash, policyHash:campaignPolicyHash(current), session:current.selection?.session };
}

async function assertAutonomousSelection(current, directory, id, path, task, retry) {
  if (current.status !== "ACTIVE" || !["campaign","run"].includes(current.selection?.kind) ||
      !current.selection.session || current.pendingRestore || await optional(reservation(directory)))
    throw new Error("Autonomous candidate recovery requires the active released campaign");
  const blocker = current.blockers?.[id];
  if (!blocker || blocker.task !== retry?.task || blocker.record !== retry.deferred ||
      !current.candidates?.[id]?.includes(path) || retry.candidate?.task !== task ||
      retry.candidate.bundle !== path || current.results[id] ||
      current.retryHistory?.[id]?.some(row => row.checkpoint === current.checkpoint))
    throw new Error("Autonomous candidate retry identity changed");
}

function assertAuthenticatedManifest({current,id,manifest}, task, manifestHash, retry) {
  if (manifest.milestone !== id || manifest.task !== task || manifest.checkpoint !== current.checkpoint ||
      hash(manifest) !== manifestHash || retry.candidate.manifestHash !== manifestHash ||
      retry.candidate.source !== hash(manifest.candidate))
    throw new Error("Autonomous candidate manifest identity changed");
  if (!manifest.paths.length || !same([...manifest.paths].sort(),changes(manifest.base,manifest.candidate).sort()))
    throw new Error("Autonomous candidate scope differs from its manifest");
  assertRestoreProgress(manifest.base,manifest.candidate,manifest.candidate,manifest.paths);
}

// The caller authenticates the failed candidate and owns the campaign lock.
export async function applyAutonomousCandidate(current, directory, {id,bundle,manifestHash,task,retry}, signal) {
  await assertAutonomousSelection(current,directory,id,bundle,task,retry);
  ensureStructuralBudget(current.execution ?? {},signal);
  const resolved = await loadCandidate(current.root,directory,current,id,bundle);
  assertAuthenticatedManifest(resolved,task,manifestHash,retry);
  await beginApplication(resolved,{...applicationIdentity(current),task,retry},signal);
  return resumeApplication(resolved,signal);
}

export async function resumeAutonomousCandidate(current, directory, signal) {
  const rows = Object.entries(current.reapplied ?? {});
  const pending = rows.find(([,row]) => row.origin === "autonomous" && row.status === "PENDING");
  if (!pending) return;
  const [id, journal] = pending;
  await assertAutonomousSelection(current,directory,id,journal.bundle,journal.task,journal.retry);
  const identity = applicationIdentity(current);
  if (rows.length !== 1 || !Object.keys(identity).every(key => journal[key] === identity[key]))
    throw new Error("Autonomous candidate application journal identity changed");
  const resolved = await loadCandidate(current.root,directory,current,id,journal.bundle);
  assertAuthenticatedManifest(resolved,journal.task,journal.manifestHash,journal.retry);
  return resumeApplication(resolved,signal);
}

async function resumeApplication({root,directory,current,id,path,manifest,blobs}, signal) {
  const journal = current.reapplied[id];
  const automatic = journal.origin === "autonomous";
  if (journal.status !== "PENDING" || journal.bundle !== path ||
      journal.checkpoint !== current.checkpoint || journal.manifestHash !== hash(manifest) ||
      !uuid.test(journal.token ?? "") || current.milestones?.[id] !== "DEFERRED" ||
      !Array.isArray(journal.applicable))
    throw new Error("Candidate application journal changed; manual recovery required");
  if (automatic) {
    ensureStructuralBudget(current.execution ?? {},signal);
    if (journal.directory !== join(directory,"reapplications",journal.token) ||
        hash(await read(join(journal.directory,"structural-baseline.json"))) !== journal.structureHash)
      throw new Error("Autonomous candidate structural baseline changed");
  }
  const backup = await loadCheckpointBytes(journal.directory,current.checkpoint);
  const before = await checkpoint(directory,current);
  if (!same(backup.tree,before)) throw new Error("Candidate checkpoint backup changed");
  if (!same(applicationPlan(before,manifest),journal.applicable))
    throw new Error("Candidate application scope changed");
  const target = applicationTarget(before,manifest.candidate,journal.applicable);
  if (hash(target) !== journal.target)
    throw new Error("Candidate application target changed");
  const entries = manifest.entries.filter(entry=>journal.applicable.includes(entry.path));
  const after = await replayMaterialization(root,before,target,entries,blobs,journal.token,signal);
  Object.assign(journal,{source:hash(after),status:"APPLIED"});
  if (automatic) {
    (current.retryHistory ??= {})[id] ??= [];
    current.retryHistory[id].push({...journal.retry,checkpoint:journal.checkpoint});
    current.milestones[id] = "READY";
  }
  await saveDurable(state(directory),current);
  if (automatic) return {kind:"ready",milestone:id};
  return `Candidate for ${id} applied but not verified. It requires a fresh milestone attempt and all original checks.`;
}

async function retryCandidate(ctx, value) {
  const { directory, current } = await activeRefactor(ctx.cwd);
  if (!current) throw new Error("No active refactoring");
  const id = Object.hasOwn(current.steps ?? {}, value) ? value :
    Object.entries(current.candidates ?? {}).find(([, bundles]) =>
      bundles.some(path => basename(path).startsWith(value)))?.[0];
  if (!id) throw new Error("Unknown milestone or preserved candidate");
  return withCampaignLock(directory, async () => {
    const latest = await read(state(directory));
    if (latest.milestones?.[id] !== "DEFERRED") throw new Error("Milestone " + id + " is not deferred");
    if (await optional(reservation(directory))) throw new Error("Resolve the active milestone reservation first");
    const tree = await snapshot(current.root);
    const source = digest(JSON.stringify(tree));
    const pending = latest.reapplied?.[id];
    if (pending?.origin === "autonomous") throw new Error("Recover the autonomous candidate through the campaign");
    if (pending && (pending.status !== "APPLIED" || pending.checkpoint !== latest.checkpoint || pending.source !== source))
      throw new Error("Pending candidate is incomplete or changed; repeat /deadlion refactor apply with the same bundle ID to recover, or review conflicting edits.");
    if (!pending && source !== latest.checkpoint)
      throw new Error("Checkout differs from verified checkpoint; apply a preserved candidate first");
    delete latest.blockers?.[id];
    latest.milestones[id] = "READY";
    await save(state(directory), latest);
    return "Milestone " + id + " queued for a fresh attempt.";
  });
}
