import { posix } from "node:path";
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

export function blockerInputs(task, tree, receipt) {
  const checks = new Map((task.policy.checks ?? []).map(check => ["plan: " + check.name, check]));
  if (task.policy.tests) checks.set("functional tests", { argv: task.policy.tests });
  const inputs = {};
  for (const failure of task.last?.failures ?? []) {
    const observed = receipt?.checks?.find(check => check.name === failure.name);
    const reason = [failure.reason, observed?.reason, observed?.data?.stderr].filter(Boolean).join("\n");
    const check = checks.get(failure.name);
    if (!check || !scopeList([check.cwd ?? "."])) continue;
    const absent = missingFile.test(reason);
    const capabilityOnly = !absent && capability.test(reason);
    if (!absent && !capabilityOnly) continue;
    for (const raw of check.argv.slice(1)) {
      if (raw.startsWith("-")) continue;
      const input = posix.join(check.cwd ?? ".", raw);
      if (!scopeList([input])) continue;
      const named = identifiesPath(raw, reason);
      if (absent ? named : !named) inputs[input] = tree.files[input] ?? null;
    }
  }
  return inputs;
}
