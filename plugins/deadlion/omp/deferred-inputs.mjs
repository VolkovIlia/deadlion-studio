import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { digest, read, save, snapshot } from "./evidence.mjs";
import { optional, reservation, state, withCampaignLock } from "./refactor-state.mjs";

export async function reconsiderDeferred(directory, root, signal) {
  if (signal?.aborted) throw new Error("CANCELLED");
  return withCampaignLock(directory, async () => {
    const current = await read(state(directory));
    if (current.root !== root) throw new Error("Campaign checkout identity changed");
    if (current.status !== "ACTIVE" || await optional(reservation(directory))) return;
    const candidates = Object.entries(current.blockers ?? {}).filter(([id, blocker]) => {
      const step = current.steps[id];
      return current.milestones?.[id] === "DEFERRED" && step && !current.results[id] &&
        step.depends.every(dep => current.results[dep]) && Object.keys(blocker.inputs ?? {}).length;
    });
    if (!candidates.length) return;
    const tree = await snapshot(root, { signal });
    if (digest(JSON.stringify(tree)) !== current.checkpoint) return;
    const changed = [];
    for (const [id, blocker] of candidates) {
      const paths = Object.keys(blocker.inputs).filter(path =>
        JSON.stringify(blocker.inputs[path]) !== JSON.stringify(tree.files[path] ?? null));
      if (!paths.length) continue;
      current.milestones[id] = "READY";
      changed.push({ id, paths, deferred: blocker.record });
    }
    if (!changed.length) return;
    if (digest(JSON.stringify(await snapshot(root, { signal }))) !== current.checkpoint)
      throw new Error("Checkout changed while reconsidering deferred milestones");
    await save(join(directory, "reactivations", randomUUID() + ".json"), {
      campaign: current.id, checkpoint: current.checkpoint, changed, at: new Date().toISOString(),
    });
    await save(state(directory), current);
  });
}
