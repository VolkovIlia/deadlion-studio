import { posix } from "node:path";
import { scopeList } from "./coverage.mjs";

function identifiesPath(path, reason) {
  return path && !path.startsWith("-") && !path.startsWith("/") && !path.includes("\\") &&
    path !== "." && path !== ".." && !path.startsWith("../") && posix.normalize(path) === path &&
    reason.includes(path);
}

export function blockerInputs(task, tree, receipt) {
  const checks = new Map((task.policy.checks ?? []).map(check => ["plan: " + check.name, check]));
  if (task.policy.tests) checks.set("functional tests", { argv: task.policy.tests });
  const inputs = {};
  for (const failure of task.last?.failures ?? []) {
    const observed = receipt?.checks?.find(check => check.name === failure.name);
    const reason = [failure.reason, observed?.reason, observed?.data?.stderr].filter(Boolean).join("\n");
    if (!/ENOENT|no such file|not found/i.test(reason)) continue;
    const check = checks.get(failure.name);
    if (!check || !scopeList([check.cwd ?? "."])) continue;
    for (const path of check.argv.slice(1)) {
      if (!identifiesPath(path, reason)) continue;
      const input = posix.join(check.cwd ?? ".", path);
      inputs[input] = tree.files[input] ?? null;
    }
  }
  return inputs;
}
