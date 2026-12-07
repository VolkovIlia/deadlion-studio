import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile, readdir, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { contains, scopeList } from "./coverage.mjs";
import { changes, digest, persist, read, save, snapshot, stateHome } from "./evidence.mjs";
import { checkpoint, matchesReservation, optional, ownerAlive, ownerIdentity, reservation, state, withCampaignLock } from "./refactor-state.mjs";
import { executionSnapshot } from "./execution.mjs";
import { validateCheckSchedule } from "./check-schedule.mjs";
import { retireStaleGrant } from "./campaign-check-catalog.mjs";

const maxRevisionGrowth = 64_000; // UTF-16 code units beyond the registered plan per amendment.
const entries = value => value.split(",").map(s => s.trim().replace(/^\x60|\x60$/g, "")).filter(s => s && s !== "—");

export function parsePlan(text) {
  if (!/^Status: (?:active|approved)\s*$/m.test(text)) throw new Error("Refactoring plan must have Status: active");
  const steps = {};
  for (const section of text.split(/^### /m).slice(1)) {
    const [heading, ...lines] = section.split("\n");
    const match = /^([A-Z][0-9]+):\s*(.+)$/.exec(heading);
    if (!match) continue;
    const [, id, title] = match;
    const fields = Object.fromEntries(lines.map(line => /^([A-Za-z]+):\s*(.+)$/.exec(line))
      .filter(Boolean).map(([, key, value]) => [key, value]));
    const missing = ["Files", "Change", "Test", "Verify", "Depends"].filter(name => !fields[name]);
    if (missing.length)
      throw new Error(`Milestone ${id}: missing required field${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}`);
    if (steps[id]) throw new Error("Duplicate milestone " + id);
    const scope = entries(fields.Files ?? "");
    if (!scopeList(scope)) throw new Error(`Milestone ${id}: invalid Files scope`);
    const owners = assignOwners(fields.Owners ?? "", scope, id);
    const retires = entries(fields.Retires ?? "");
    steps[id] = { id, title, scope, owners, depends: entries(fields.Depends), verify: fields.Verify, change: fields.Change,
      test: fields.Test, ...(retires.length ? { retires } : {}), ...planRequirements(fields) };
  }
  if (!Object.keys(steps).length) throw new Error("Refactoring plan has no milestones");
  validateDependencies(steps);
  return steps;
}

function planRequirements(fields) {
  const required = entries(fields.Required ?? "");
  return { advisory: entries(fields.Advisory ?? ""), unsupported: entries(fields.Constraints ?? ""), required,
    checks: [...new Set([...entries(fields.Checks ?? ""), ...required])] };
}

function assignOwners(value, scope, id) {
  const owners = Object.create(null);
  for (const assignment of entries(value)) {
    const [agent, path, extra] = assignment.split("=");
    if (extra || !/^[a-z][a-z0-9-]*$/.test(agent) || !scopeList([path]) ||
        !scope.some(item => contains(item, path)))
      throw new Error("Invalid subagent scope in " + id);
    if (Object.values(owners).flat().some(other => contains(other, path) || contains(path, other)))
      throw new Error("Overlapping subagent scopes in " + id);
    (owners[agent] ??= []).push(path);
  }
  return owners;
}

function validateDependencies(steps) {
  const visited = new Set();
  const visiting = new Set();
  function visit(id) {
    if (!Object.hasOwn(steps, id)) throw new Error("Unknown milestone dependency: " + id);
    if (visiting.has(id)) throw new Error("Cyclic milestone dependency at " + id);
    if (visited.has(id)) return;
    visiting.add(id);
    steps[id].depends.forEach(visit);
    visiting.delete(id);
    visited.add(id);
  }
  Object.keys(steps).forEach(visit);
}

export async function planSource(root, path) {
  const fullPath = resolve(root, path);
  const name = relative(root, fullPath);
  if (!scopeList([name]) || isAbsolute(name) || await realpath(fullPath) !== fullPath)
    throw new Error("Refactoring plan must be a regular file inside the project");
  const handle = await open(fullPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let text;
  try {
    if (!(await handle.stat()).isFile()) throw new Error("Refactoring plan must be a regular file");
    text = new TextDecoder("utf-8", {fatal:true, ignoreBOM:true}).decode(await handle.readFile());
  } finally { await handle.close(); }
  const steps = parsePlan(text);
  return { path: name, steps, text, planHash: digest(JSON.stringify(steps)) };
}

export async function revisePlan(workspace, value, ctx = workspace.ctx) {
  const { directory, root } = workspace;
  const [token, ...reason] = value.trim().split(/\s+/);
  return withCampaignLock(directory, async () => {
    const current = await adoptLatestRevision(directory, await read(state(directory)));
    if (!["ACTIVE", "PAUSED", "WAITING"].includes(current.status))
      throw new Error("Resolve the milestone reservation before revising the campaign");
    // A revision may replace the live attempt it interrupts: the owning session
    // releases that attempt and the milestone returns to the ready set.
    const active = await optional(reservation(directory));
    const live = active ? await liveAttempt(current, active, ctx) : undefined;
    const spec = await planSource(root, current.path);
    if (!token) return "Candidate plan " + spec.planHash + " · use revise <hash> <reason> to approve.";
    if (token !== spec.planHash || !reason.length) throw new Error("Use the current plan hash and a reason");
    if (spec.planHash === current.planHash && spec.text === current.text && !live)
      return "Plan revision " + current.revision + " is current; the campaign state was reconciled.";
    for (const id of Object.keys(current.results)) {
      if (JSON.stringify(spec.steps[id]) !== JSON.stringify(current.steps[id]))
        throw new Error("Keep verified milestones unchanged. Add a follow-up milestone for new requirements.");
    }
    const global = await read(join(directory, "global.json"));
    const origin = await read(join(global.baselineTask, "task.json"));
    const policy = current.artifactPolicy?.revisions?.at(-1)?.after ?? origin.policy;
    validateCheckSchedule(policy, spec.steps);
    const prior = await checkpoint(directory, current);
    const tree = await snapshot(root);
    const nextStep = live && spec.steps[live.id];
    const continueAttempt = Boolean(live && nextStep && nextStep.depends.every(dep => Object.hasOwn(current.results, dep)));
    if (live && !continueAttempt)
      throw new Error("This revision changes the live milestone's dependencies or removes it; defer the attempt first.");
    // The live attempt's own bytes are exactly what this revision re-declares:
    // the old and the revised scope own them. Anything else is unrelated work.
    const scopes = live ? [...live.task.refactor.step.scope, ...(nextStep?.scope ?? [])] : [];
    const unrelated = changes(prior, tree).filter(path => path !== current.path &&
      !scopes.some(scope => contains(scope, path)));
    if (unrelated.length)
      throw new Error("Review unrelated checkout changes before approving the plan: " + unrelated.join(", "));
    const revision = Math.max(current.revision, ...await planNumbers(directory)) + 1;
    await save(join(directory, "plans", revision + ".json"), { ...spec, reason: reason.join(" "), parent: current.planHash });
    const checkpointPath = "checkpoint-plan-" + revision + ".json";
    // Rebase the live attempt onto a plan-only checkpoint: its candidate bytes
    // stay in the worktree as the unverified change the next gate must judge.
    let nextTree = tree;
    if (continueAttempt) {
      nextTree = structuredClone(prior);
      if (tree.files[current.path]) nextTree.files[current.path] = tree.files[current.path];
      else delete nextTree.files[current.path];
      nextTree.base = tree.base; nextTree.git = tree.git; nextTree.root = tree.root;
    }
    await save(join(directory, checkpointPath), nextTree);
    const next = { ...current, ...spec, revision, checkpointPath,
      checkpoint: digest(JSON.stringify(nextTree)), finalPlanHash: undefined };
    if (continueAttempt) {
      if (live.takeover) {
        active.session = ctx.sessionManager.getSessionId();
        active.owner = await ownerIdentity();
        next.selection = { ...current.selection, session: active.session };
      }
      const task = live.task;
      task.refactor.step = nextStep;
      task.refactor.planHash = next.planHash;
      task.refactor.revision = revision;
      task.baselineHash = next.checkpoint;
      // The snapshot and its bytes follow the rebased checkpoint; otherwise the
      // next verify reports a changed baseline receipt or missing byte bundle.
      await save(join(task.directory, "baseline.json"), nextTree);
      const bundlePath = join(task.directory, "checkpoint-bytes", "manifest.json");
      const bundle = await read(bundlePath).catch(() => null);
      if (bundle) await save(bundlePath, { ...bundle, checkpoint: next.checkpoint, tree: nextTree });
      delete task.catalogRevision;
      delete task.catalogSelection;
      const { campaignGrant, campaignBindings, ...policyBase } = task.policy;
      task.policy = { ...policyBase, checks: (policyBase.checks ?? []).filter(check => !check.campaignCatalog) };
      delete task.last;
      delete task.fullGate;
      delete task.baselineReceipt;
      task.state = "IMPLEMENTATION";
      await persist(task);
      await save(reservation(directory), { ...active, checkpoint: next.checkpoint,
        planHash: next.planHash, revision, ...(live.takeover && { session: active.session, owner: active.owner }) });
    }
    // A revised declaration invalidates the old refusal: the milestone starts a
    // fresh attempt under the new step instead of waiting on a stale decision.
    const requeued = requeueRevised(next, current, spec, live?.id);
    retireStaleGrant(next);
    await save(state(directory), next);
    return "Approved plan revision " + revision +
      (continueAttempt ? `; continued the live attempt ${live.id} on the revised declaration. ` +
        "Run deadlion_verify action=plan_checks to rebind its checks, then verify." : "") +
      (requeued.length ? ` Requeued ${requeued.join(", ")} under the revised declaration.` : "");
  });
}

async function planNumbers(directory) {
  return (await readdir(join(directory, "plans")).catch(() => []))
    .map(name => /^(\d+)\.json$/.exec(name)?.[1]).filter(Boolean).map(Number).filter(Number.isInteger);
}

// A revision record is written before the state pointer. If the process dies
// between the two writes the snapshot chain still proves the missing revision:
// every parent hash must link, and its checkpoint bytes must exist.
async function adoptLatestRevision(directory, current) {
  const numbers = (await planNumbers(directory)).sort((a, b) => a - b);
  const latest = numbers.at(-1) ?? 0;
  if (latest <= current.revision) return current;
  let parent = current.planHash, snapshot;
  for (const revision of numbers.filter(n => n > current.revision)) {
    snapshot = await read(join(directory, "plans", revision + ".json"));
    if (snapshot.parent !== parent || snapshot.path !== current.path ||
        digest(JSON.stringify(snapshot.steps)) !== snapshot.planHash) return current;
    const checkpointPath = "checkpoint-plan-" + revision + ".json";
    const tree = await read(join(directory, checkpointPath)).catch(() => null);
    if (!tree) return current;
    if (revision === latest) {
      const next = { ...current, path: snapshot.path, steps: snapshot.steps, text: snapshot.text,
        planHash: snapshot.planHash, revision, checkpointPath, checkpoint: digest(JSON.stringify(tree)),
        finalPlanHash: undefined };
      requeueRevised(next, current, snapshot);
      retireStaleGrant(next);
      await save(state(directory), next);
      return next;
    }
    parent = snapshot.planHash;
  }
  return current;
}

// Only a deferred refusal is stale evidence. A cancelled milestone stays
// cancelled until the owner starts it explicitly.
function requeueRevised(next, current, spec, skip) {
  const requeued = [];
  for (const [id, before] of Object.entries(current.steps)) {
    if (current.results[id] || id === skip || JSON.stringify(before) === JSON.stringify(spec.steps?.[id])) continue;
    if (current.milestones?.[id] !== "DEFERRED") continue;
    requeued.push(id);
    next.milestones = { ...(next.milestones ?? current.milestones), [id]: "READY" };
    if (next.blockers) { next.blockers = { ...next.blockers }; delete next.blockers[id]; }
  }
  return requeued;
}

// Only the session that owns the reservation may revise it away, and only when
// the attempt still matches the campaign's current milestone.
export async function liveAttempt(current, active, ctx) {
  const session = ctx?.sessionManager?.getSessionId?.();
  const stale = Boolean(active.owner) && !(await ownerAlive(active.owner));
  // A dead process cannot keep an attempt bound, even when the tool context
  // carries no session id. A live owner still requires its own session.
  if (!stale && (!session || active.session !== session))
    throw new Error("The owning OMP session must revise its own live attempt");
  const task = await read(join(stateHome(), active.task, "task.json"));
  if (task?.refactor?.campaign !== current.id || task?.refactor?.id !== active.id ||
      task.root !== current.root || task.baselineHash !== active.checkpoint)
    throw new Error("The live attempt no longer matches the campaign revision");
  return { id: active.id, task, takeover: Boolean(session) && active.session !== session };
}


function planHeader(text) {
  return text.split(/^### /m, 1)[0];
}

export function validateTechnicalRevision(current, proposed) {
  if (planHeader(current.text) !== planHeader(proposed.text))
    throw new Error("Keep the approved plan header and goal");
  const additions = Object.values(proposed.steps).filter(step => !Object.hasOwn(current.steps, step.id));
  if (!additions.length) throw new Error("Provide new, independently verifiable prerequisite work");
  const retired = retiredIds(current, proposed, additions);
  for (const [id, before] of Object.entries(current.steps)) {
    if (retired.has(id)) {
      if (!proposed.steps[id]) continue;
      throw new Error("Retired milestone must leave the plan: " + id);
    }
    const after = proposed.steps[id];
    if (!after) throw new Error("Existing milestones are required");
    const keepp = before.depends.filter(dep => !retired.has(dep));
    const allowed = current.results[id] ? before : { ...before, depends: after.depends };
    if (JSON.stringify(allowed) !== JSON.stringify(after) || keepp.some(dep => !after.depends.includes(dep)))
      throw new Error("Keep milestone requirements, scope and dependencies intact: " + id);
    for (const gone of before.depends.filter(dep => retired.has(dep)))
      if (!after.depends.some(dep => Object.hasOwn(proposed.steps, dep) && !Object.hasOwn(current.steps, dep)))
        throw new Error(`Replacement dependency is required for retired ${gone} in ${id}`);
  }
  for (const step of additions) {
    const retirement = (step.retires ?? []).filter(id => Object.hasOwn(current.steps, id));
    if (retirement.length) {
      const parents = retirement.flatMap(id => current.steps[id].depends);
      if (parents.some(dep => !step.depends.includes(dep)) || !step.depends.some(dep => parents.includes(dep)))
        throw new Error("A replacement stage inherits the retired stage's dependencies");
      continue;
    }
    const parents = Object.values(current.steps).filter(original => proposed.steps[original.id].depends.includes(step.id));
    const contained = original => step.scope.every(path => original.scope.some(scope => contains(scope, path)));
    if (!parents.length || !parents.every(contained)) throw new Error("New prerequisites must stay inside their approved parent scope");
    const duplicate = Object.values(current.steps).some(original =>
      original.change.trim().toLowerCase() === step.change.trim().toLowerCase() &&
      JSON.stringify(original.scope) === JSON.stringify(step.scope));
    if (duplicate) throw new Error("This prerequisite repeats recorded work");
  }
}

// A dead prerequisite may be replaced by an added stage that covers its scope.
// The replacement is atomic: the retired stage must be unverified, named by an
// added stage, and every dependent edge moves to that stage.
function retiredIds(current, proposed, additions) {
  const retired = new Set(additions.flatMap(step => step.retires ?? []));
  for (const id of retired) {
    const before = current.steps[id];
    if (!before || current.results[id]) throw new Error("Only an unverified milestone can be retired: " + id);
    if (proposed.steps[id]) throw new Error("Retired milestone must leave the plan: " + id);
    const replacements = additions.filter(step => (step.retires ?? []).includes(id));
    if (!replacements.some(step => before.scope.every(path => step.scope.some(scope => contains(scope, path)))))
      throw new Error("A replacement stage must cover the retired scope: " + id);
  }
  return retired;
}

export async function adoptTechnicalPlan(task, text, reason, ctx) {
  const { directory, id } = task.refactor;
  return withCampaignLock(directory, async () => {
    const current = await read(state(directory));
    const active = await read(reservation(directory));
    const attempt = task.recovery?.lastDecision ?? task.recovery?.recent.at(-1);
    if (!matchesReservation(current, active, task) ||
        active.session !== ctx.sessionManager?.getSessionId() || active.owner?.pid !== process.pid)
      throw new Error("Milestone no longer owns the approved plan");
    if (!attempt?.receipt || current.revisionCauses?.includes(attempt.signature))
      throw new Error("A plan revision needs a new recorded cause");
    assertEditablePlan(task, current, text, reason);
    const before = await planSource(task.root, current.path);
    const proposed = { ...before, text, steps: parsePlan(text) };
    proposed.planHash = digest(JSON.stringify(proposed.steps));
    validateTechnicalRevision(current, proposed);
    validateCheckSchedule(task.policy, proposed.steps);
    const prior = await checkpoint(directory, current);
    if (before.text !== current.text || before.planHash !== current.planHash ||
        digest(JSON.stringify(await snapshot(task.root))) !== current.checkpoint)
      throw new Error("Restore owned candidate changes to the last verified checkpoint before replanning");
    const retired = Object.values(proposed.steps).flatMap(step => step.retires ?? []);
    await writeTechnicalPlan(task, current, proposed, before, prior, { id, cause: attempt.signature, reason, retired });
  });
}

function assertEditablePlan(task, current, text, reason) {
  const protectedPaths = [...task.policy.protectedPaths ?? [], ...task.policy.verificationInputs ?? []];
  if (protectedPaths.some(item => contains(item, current.path))) throw new Error("The operator protected the plan file");
  if (!reason.trim()) throw new Error("Provide an engineering rationale");
  if (text.length - current.text.length > maxRevisionGrowth)
    throw new Error(`Technical plan growth exceeds ${maxRevisionGrowth} characters per revision`);
}

async function writeTechnicalPlan(task, current, proposed, before, prior, detail) {
  const directory = task.refactor.directory;
  const path = join(task.root, current.path);
  const revision = current.revision + 1;
  // The replacement lives beside the plan, so rename is atomic on the project filesystem.
  const replacement = path + "." + randomUUID();
  let changed = false;
  let committed = false;
  try {
    const mode = prior.files[current.path]?.[1]?.[0] ?? 0o644;
    await writeFile(replacement, proposed.text, { flag: "wx", mode: mode & 0o777 });
    if (await readFile(path, "utf8") !== before.text) throw new Error("Plan changed during revision");
    await rename(replacement, path);
    changed = true;
    const tree = await snapshot(task.root);
    if (changes(prior, tree).some(item => item !== current.path)) throw new Error("Checkout changed during revision");
    const checkpointPath = "checkpoint-plan-" + revision + ".json";
    await save(join(directory, "plans", revision + ".json"), { ...proposed, ...detail, parent: current.planHash });
    await save(join(directory, checkpointPath), tree);
    const milestones = { ...current.milestones, [detail.id]: "REPLANNING",
      ...Object.fromEntries((detail.retired ?? []).map(id => [id, "RETIRED"])) };
    const next = { ...current, ...proposed, milestones, revision, checkpointPath, finalPlanHash: undefined,
      retired: { ...current.retired, [task.id]: detail.id },
      revisionCauses: [...current.revisionCauses ?? [], detail.cause], execution: executionSnapshot(task),
      checkpoint: digest(JSON.stringify(tree)) };
    retireStaleGrant(next);
    await save(state(directory), next);
    committed = true;
    await unlink(reservation(directory));
  } catch (error) {
    if (changed && !committed && await readFile(path, "utf8") === proposed.text)
      await writeFile(path, before.text);
    throw error;
  } finally {
    await unlink(replacement).catch(error => { if (error.code !== "ENOENT") throw error; });
  }
}
