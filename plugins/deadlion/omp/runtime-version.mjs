import { readFileSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../package.json", import.meta.url));
const loadedRoot = dirname(root);
const loaded = JSON.parse(readFileSync(root, "utf8")).version;
const id = "deadlion@deadlion-studio";

async function json(file) {
  try { return JSON.parse(await readFile(file, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; return null; }
}

export async function runtimeVersion(cwd, task) {
  const pinned = task?.tools?.integration ?? null;
  const base = join(homedir(), process.env.PI_CONFIG_DIR || ".omp");
  const locations = [["project", join(cwd, ".omp")], ["user", base]];
  for (const [scope, dir] of locations) {
    const plugins = join(dir, "plugins");
    const entry = (await json(join(plugins, "installed_plugins.json")))?.plugins?.[id]
      ?.find(record => record.scope === scope);
    const link = join(plugins, "node_modules/deadlion-studio");
    const target = await realpath(link).catch(error => { if (error.code !== "ENOENT") throw error; });
    if (entry && (entry.installPath === loadedRoot || (target === entry.installPath &&
        dirname(entry.installPath) === dirname(loadedRoot) && basename(loadedRoot).startsWith("deadlion-studio___deadlion___")))) {
      return { loaded, onDisk: (await json(join(entry.installPath, "package.json")))?.version ?? null,
        pinned, source: entry.installPath, kind: "marketplace", scope, upgrade: ["omp plugin marketplace update deadlion-studio",
          `omp plugin upgrade --scope=${scope} ${id}`, "omp plugin list", "Reload the same OMP session."] };
    }
    if (target === loadedRoot) return { loaded, onDisk: (await json(root))?.version ?? null,
      pinned, source: target, scope, kind: "link" };
  }
  return { loaded, onDisk: (await json(root))?.version ?? null, pinned, source: loadedRoot };
}
