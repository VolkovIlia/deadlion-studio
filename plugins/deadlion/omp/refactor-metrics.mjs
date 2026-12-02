import { fileURLToPath } from "node:url";
import { chargeAnalysis, exhausted, operationTimeout, timeLeft } from "./execution.mjs";
import { execute } from "./process.mjs";

export { captureStructure, ensureStructuralBudget, structuralOptions };
const metricsHelper = fileURLToPath(new URL("structural.py", import.meta.url));
export async function structuralMetrics(root, options = {}) {
  const result = await execute(["python3", "-I", metricsHelper], { cwd: root, maxBytes: 32 << 20, ...options });
  if (result.code) throw new Error(result.stderr.trim().split("\n").at(-1));
  return JSON.parse(result.stdout);
}

function ensureStructuralBudget(task, signal, now = Date.now()) {
  if (signal?.aborted) throw new Error("CANCELLED");
  const reason = exhausted(task, now);
  if (reason) throw new Error(reason);
}

function structuralOptions(task, signal, now = Date.now()) {
  ensureStructuralBudget(task, signal, now);
  return { signal, timeout: Math.min(operationTimeout(task), timeLeft(task, now)) };
}

async function captureStructure(task, signal) {
  const started = Date.now();
  const options = structuralOptions(task, signal, started);
  try { return await structuralMetrics(task.root, options); }
  finally { chargeAnalysis(task, started); }
}
