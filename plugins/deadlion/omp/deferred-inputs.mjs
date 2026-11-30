import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { digest, read, save, snapshot } from "./evidence.mjs";
import { optional, reservation, state, withCampaignLock } from "./refactor-state.mjs";
import { executablePath } from "./blocker-inputs.mjs";

export async function reconsiderDeferred(directory, root, signal) {
  if (signal?.aborted) throw new Error("CANCELLED");
  return withCampaignLock(directory, async () => {
    const current = await read(state(directory));
    if (current.root !== root) throw new Error("Campaign checkout identity changed");
    if (current.status !== "ACTIVE" || await optional(reservation(directory))) return;
    const candidates = Object.entries(current.blockers ?? {}).filter(([id, blocker]) => {
      const step = current.steps[id];
      const inputs = blocker.inputs ?? {};
      const paths = inputs.paths ?? inputs;
      const commands = inputs.commands ?? [];
      return current.milestones?.[id] === "DEFERRED" && step && !current.results?.[id] &&
        step.depends.every(dep => current.results?.[dep]) && (Object.keys(paths).length || commands.length);
    });
    if (!candidates.length) return;
    const tree = await snapshot(root, { signal });
    if (digest(JSON.stringify(tree)) !== current.checkpoint) return;
    const changed = [];
    for (const [id, blocker] of candidates) {
      const inputs = blocker.inputs ?? {};
      const paths = Object.keys(inputs.paths ?? inputs).filter(path =>
        JSON.stringify((inputs.paths ?? inputs)[path]) !== JSON.stringify(tree.files[path] ?? null));
      const commands = (inputs.commands ?? []).filter(({ command, cwd }) => executablePath(command, cwd));
      if (!paths.length && !commands.length) continue;
      current.milestones[id] = "READY";
      changed.push({ id, paths, commands: commands.map(({ command, cwd }) => ({ command, cwd })), deferred: blocker.record });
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
