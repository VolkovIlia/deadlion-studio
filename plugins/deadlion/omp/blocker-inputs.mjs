import { accessSync, constants } from "node:fs";
import { delimiter, isAbsolute, join, posix, resolve } from "node:path";
import { scopeList } from "./coverage.mjs";

function identifiesPath(path, reason) {
  return path && !path.startsWith("-") && !path.startsWith("/") && !path.includes("\\") &&
    path !== "." && path !== ".." && !path.startsWith("../") && posix.normalize(path) === path &&
    reason.includes(path);
}

export function executablePath(command, cwd, pathValue = process.env.PATH ?? "") {
  const candidates = command.includes("/") || command.includes("\\")
    ? [isAbsolute(command) ? command : resolve(cwd, command)]
    : pathValue.split(delimiter).filter(Boolean).map(directory => join(directory, command));
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "EACCES"].includes(error.code)) throw error;
    }
  }
}

export function blockerInputs(task, tree, receipt) {
  const checks = new Map((task.policy.checks ?? []).map(check => ["plan: " + check.name, check]));
  if (task.policy.tests) checks.set("functional tests", { argv: task.policy.tests });
  const inputs = { paths: {}, commands: [] };
  for (const failure of task.last?.failures ?? []) {
    const observed = receipt?.checks?.find(check => check.name === failure.name);
    const reason = [failure.reason, observed?.reason, observed?.data?.stderr].filter(Boolean).join("\n");
    if (!/ENOENT|no such file|not found/i.test(reason)) continue;
    const check = checks.get(failure.name);
    if (!check || !scopeList([check.cwd ?? "."])) continue;
    const cwd = resolve(tree.root ?? task.root ?? process.cwd(), check.cwd ?? ".");
    const command = check.argv[0];
    if (command && reason.includes(command) && !executablePath(command, cwd))
      inputs.commands.push({ command, cwd });
    for (const path of check.argv.slice(1)) {
      if (!identifiesPath(path, reason)) continue;
      const input = posix.join(check.cwd ?? ".", path);
      inputs.paths[input] = tree.files[input] ?? null;
    }
  }
  return inputs;
}
