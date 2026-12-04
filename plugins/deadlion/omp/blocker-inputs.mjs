import { accessSync, constants, statSync } from "node:fs";
import { basename, delimiter, posix, resolve } from "node:path";
import { scopeList } from "./coverage.mjs";

function identifiesPath(path, reason) {
  return path && !path.startsWith("-") && !path.startsWith("/") && !path.includes("\\") &&
    path !== "." && path !== ".." && !path.startsWith("../") && posix.normalize(path) === path &&
    reason.includes(path);
}

// A capability, configuration, tool, dependency or version blocker is resolved by
// changing a file the check already depends on, not by creating a missing path.
const capability = /capability|config|tool|dependency|version|missing (?:module|tool|command)/i;
const missingFile = /ENOENT|no such file|not found/i;
const missingTool = /not found|not installed|unavailable|ENOENT|failed to spawn/i;

export function executablePath(command, cwd) {
  const candidates = command.includes("/") ? [resolve(cwd, command)] :
    (process.env.PATH ?? "").split(delimiter).map(dir => resolve(cwd, dir || ".", command));
  for (const path of candidates) {
    try { if (statSync(path).isFile()) { accessSync(path, constants.X_OK); return path; } }
    catch (error) { if (!["ENOENT","ENOTDIR","EACCES"].includes(error.code)) throw error; }
  }
}

export function emptyPytestReport(check) {
  const stats = check?.coverage?.execution;
  return check?.executed === true && check.status === "NOT VERIFIED" && check.data?.code === 0 &&
    /^(candidate|original-tests): no selected pytest nodes$/.test(check.reason) &&
    stats?.source === "pytest phase report" && stats.incomplete === true && stats.passed === 0 &&
    Array.isArray(stats.passedNames) && !stats.passedNames.length;
}

export function blockerInputs(task, tree, receipt, inventory = {}) {
  const checks = new Map((task.policy.checks ?? []).map(check => ["plan: " + check.name, check]));
  if (task.policy.tests) checks.set("functional tests", { argv: task.policy.tests });
  const inputs = {};
  const tools = {}, commands = [];
  for (const failure of task.last?.failures ?? []) {
    const observed = receipt?.checks?.find(check => check.name === failure.name);
    if (emptyPytestReport(observed)) continue;
    const reason = [failure.reason, observed?.reason, observed?.data?.stderr].filter(Boolean).join("\n");
    const check = checks.get(failure.name);
    if (!check || !scopeList([check.cwd ?? "."])) continue;
    const absent = missingFile.test(reason);
    const capabilityOnly = !absent && capability.test(reason);
    if (!absent && !capabilityOnly) continue;
    const command = check.argv[0];
    const cwd = resolve(tree.root ?? task.root ?? process.cwd(), check.cwd ?? ".");
    if (command && missingTool.test(reason) && reason.includes(command) && !executablePath(command, cwd))
      commands.push({command, cwd});
    const toolName = basename(command ?? "");
    if (Object.hasOwn(inventory, toolName) && !inventory[toolName].path && missingTool.test(reason))
      tools[toolName] = inventory[toolName];
    for (const raw of check.argv.slice(1)) {
      if (raw.startsWith("-")) continue;
      const input = posix.join(check.cwd ?? ".", raw);
      if (!scopeList([input])) continue;
      const named = identifiesPath(raw, reason);
      if (absent ? named : !named) inputs[input] = tree.files[input] ?? null;
    }
  }
  return { inputs, tools, ...(commands.length ? {commands} : {}) };
}
