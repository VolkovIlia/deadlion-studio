import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { contains } from "./coverage.mjs";
import { changes, digest, read, save, snapshot } from "./evidence.mjs";
import { execute } from "./process.mjs";
import { executionSnapshot } from "./execution.mjs";
import { activeRefactor, checkpoint, optional, reservation, state, withCampaignLock } from "./refactor-state.mjs";
import { captureStructure } from "./refactor-metrics.mjs";
import { applicationTarget, checkRestoreTemps, classifyCandidatePaths, loadCheckpointBytes,
  readBundle, replayMaterialization, saveCheckpointBytes, saveDurable } from "./candidate-bundle.mjs";

export { applyCandidate, reconcileCheckpoint, reintegrateCandidates, retryCandidate };
async function reconcileCheckpoint(ctx) {
  const { directory, root, current } = await activeRefactor(ctx.cwd);
  if (!current) throw new Error("No active refactoring");
  return withCampaignLock(directory, async () => {
    if (await optional(reservation(directory))) throw new Error("Resolve the active milestone before reconciling");
    const entry = await read(state(directory));
    const original = await checkpoint(directory, entry);
    const checkout = await snapshot(root);
    const paths = changes(original, checkout);
    if (paths.some(path => JSON.stringify(original.files[path]?.[1]) !== JSON.stringify(checkout.files[path]?.[1])))
      throw new Error("Checkpoint has changes to tested bytes. Review the checkout before proceeding.");
    if (paths.length) {
      const result = await execute(["git", "diff", "--name-only", "-z"], { cwd: root });
      const dirty = new Set(result.stdout.split("\0"));
      if (result.code || paths.some(path => dirty.has(path)))
        throw new Error("The index has changes that differ from the tested files");
    }
    entry.checkpoint = digest(JSON.stringify(checkout));
    entry.checkpointPath = "checkpoint-reconciled.json";
    await save(join(directory, entry.checkpointPath), checkout);
    await save(state(directory), entry);
    return "Checkpoint reconciled. The original baseline and milestone receipts were preserved.";
  });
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
  const { manifest, blobs } = await readBundle(path);
  if (!manifest.base || digest(JSON.stringify(manifest.base)) !== manifest.checkpoint)
    throw new Error("Preserved candidate does not record its verified base");
  const step = current.steps[id];
  if (!step) throw new Error("Preserved candidate references an unknown milestone");
  const outside = manifest.paths.filter(item => !step.scope.some(scope => contains(scope, item)));
  if (outside.length)
    throw new Error("Preserved candidate is outside milestone " + id + " scope: " + outside.join(", "));
  const tree = await snapshot(root);
  return { root, directory, current, id, path, manifest, blobs, tree,
    plan: classifyCandidatePaths(manifest.base, manifest.candidate, tree, manifest.paths) };
}

async function reintegrateCandidates(ctx, value) {
  const resolved = await candidateBundle(ctx, value);
  if (resolved.entries)
    return resolved.entries.map(([id, path]) => `${id} ${path}`).join("\n") || "No preserved candidates.";
  return JSON.stringify({ candidate: basename(resolved.path), milestone: resolved.id,
    plan: resolved.plan, applied: false });
}

async function applyCandidate(ctx, value) {
  const workspace = await activeRefactor(ctx.cwd);
  return withCampaignLock(workspace.directory, async () => {
  const resolved = await candidateBundle(ctx, value);
  const { root, directory, current, id, path, manifest, plan } = resolved;
  if (await optional(reservation(directory))) throw new Error("Resolve the active milestone reservation first");
  const pending = current.reapplied?.[id];
  if (pending?.status === "PENDING" && pending.bundle === path)
    return resumeApplication(resolved);
  if (Object.keys(current.reapplied ?? {}).length) throw new Error("Resolve the pending candidate before applying another");
  if (current.milestones?.[id] !== "DEFERRED") throw new Error("Only a deferred milestone candidate can be applied");
  if (digest(JSON.stringify(await snapshot(root))) !== current.checkpoint)
    throw new Error("Checkout changed since the checkpoint; reconcile first");
  const conflicts = plan.filter(row => row.status === "CONFLICT").map(row => row.path);
  if (conflicts.length) throw new Error("Candidate conflicts with the checkpoint: " + conflicts.join(", "));
  const before = await checkpoint(directory, current);
  const origin = await read(join((await read(join(directory, "global.json"))).baselineTask, "task.json"));
  const meter = { ...origin, ...current.execution };
  const backup = join(directory, "reapplications", randomUUID());
  const structure = await captureStructure(meter);
  current.execution = executionSnapshot(meter);
  if (digest(JSON.stringify(await snapshot(root))) !== current.checkpoint)
    throw new Error("Checkout changed while measuring candidate baseline");
  await saveCheckpointBytes(backup, root, before, current.steps[id].scope);
  await saveDurable(join(backup, "structural-baseline.json"), structure);
  const applicable = plan.filter(row => row.status === "APPLICABLE").map(row => row.path);
  const target = applicationTarget(before,manifest.candidate,applicable);
  const entries = manifest.entries.filter(entry=>applicable.includes(entry.path));
  const token = randomUUID();
  await checkRestoreTemps(root,entries,token);
  current.reapplied = { [id]: { directory:backup, checkpoint:current.checkpoint,
    bundle:path, manifestHash:digest(JSON.stringify(manifest)), paths:manifest.paths,
    applicable, target:digest(JSON.stringify(target)), token, status:"PENDING" } };
  await saveDurable(state(directory),current);
  return resumeApplication(resolved);
  });
}

async function resumeApplication({root,directory,current,id,path,manifest,blobs}) {
  const journal = current.reapplied[id];
  if (journal.status !== "PENDING" || journal.bundle !== path ||
      journal.checkpoint !== current.checkpoint || journal.manifestHash !== digest(JSON.stringify(manifest)) ||
      !/^[a-f0-9-]{36}$/.test(journal.token ?? "") ||
      current.milestones?.[id] !== "DEFERRED" ||
      !Array.isArray(journal.applicable))
    throw new Error("Candidate application journal changed; manual recovery required");
  const backup = await loadCheckpointBytes(journal.directory,current.checkpoint);
  const before = await checkpoint(directory,current);
  if (digest(JSON.stringify(backup.tree)) !== digest(JSON.stringify(before)))
    throw new Error("Candidate checkpoint backup changed");
  const plan = classifyCandidatePaths(manifest.base,manifest.candidate,before,manifest.paths);
  if (plan.some(row=>row.status==="CONFLICT") ||
      JSON.stringify(plan.filter(row=>row.status==="APPLICABLE").map(row=>row.path)) !== JSON.stringify(journal.applicable))
    throw new Error("Candidate application scope changed");
  const target = applicationTarget(before,manifest.candidate,journal.applicable);
  if (digest(JSON.stringify(target)) !== journal.target)
    throw new Error("Candidate application target changed");
  const entries = manifest.entries.filter(entry=>journal.applicable.includes(entry.path));
  const after = await replayMaterialization(root,before,target,entries,blobs,journal.token);
  Object.assign(journal,{source:digest(JSON.stringify(after)),status:"APPLIED"});
  await saveDurable(state(directory),current);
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
