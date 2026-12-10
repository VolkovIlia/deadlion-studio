import { isAbsolute, relative, sep } from 'node:path';
import { contains } from './coverage.mjs';

// Absolute verifier inputs and project-relative plan scopes describe the same
// bytes. Normalize to the project path before comparing them.
export function projectPath(root, path) {
  if (typeof path !== "string" || !path) return;
  const rel = isAbsolute(path) ? relative(root, path) : path;
  if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) return;
  return rel.split(sep).join("/");
}

export function declaredInputs(scope = [], root, paths = []) {
  if (!paths?.length) return;
  const normalized = paths.map(path => projectPath(root, path));
  if (normalized.some(path => !path)) return;
  if (!normalized.every(path => scope.some(entry => contains(entry, path)))) return;
  return paths;
}

function changedKeys(before = {}, after = {}) {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
    .filter(key => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
}

function summary(label, names) {
  if (!names.length) return;
  const suffix = names.length > 8 ? ` (+${names.length - 8} more)` : "";
  return `${label}: ${names.slice(0, 8).join(", ")}${suffix}`;
}

// The OMP runtime is not a verification input: upgrading OMP must not invalidate
// a task. Analyzer identities, oracles and the verifier core stay pinned.
function analyzers(tools = {}) {
  const copy = { ...tools };
  delete copy.omp;
  return copy;
}

export function pinnedInputs(spec = {}) {
  return { core: spec.core, inputs: spec.inputs, tools: analyzers(spec.tools) };
}

export function coreOnlyChange(before, after) {
  return Boolean(before.core && after.core && before.core !== after.core &&
    !changedKeys(before.inputs, after.inputs).length &&
    !changedKeys(analyzers(before.tools), analyzers(after.tools)).length &&
    ["protected", "approvedCommands", "protectedArtifacts"].every(key =>
      JSON.stringify(before[key]) === JSON.stringify(after[key])));
}

export function inputDifferences(before = {}, after = {}) {
  return [
    before.core !== after.core && "Deadlion Core",
    summary("verification inputs", changedKeys(before.inputs, after.inputs)),
    summary("analyzers or tools", changedKeys(analyzers(before.tools), analyzers(after.tools))),
  ].filter(Boolean);
}

/** Newly installed approved executables may be reviewed; existing oracle bytes never are. */
export function analyzerOnlyChange(before = {}, after = {}) {
  const old = pinnedInputs(before).tools ?? {};
  const next = pinnedInputs(after).tools ?? {};
  const changed = changedKeys(old, next);
  const approved = new Set((after.approvedCommands ?? before.approvedCommands ?? []).map(row => row.path));
  const configs = new Set([...(before.configs ?? []), ...(after.configs ?? [])]);
  const paths = new Set(changed.flatMap(name => [old[name]?.path, next[name]?.path]).filter(Boolean));
  const inputs = changedKeys(before.inputs, after.inputs);
  return {
    changed,
    analyzerOnly: changed.length > 0 && before.core === after.core &&
      changed.every(name => name !== "python3" && !approved.has(old[name]?.path) && !approved.has(next[name]?.path)) &&
      inputs.every(path => configs.has(path) || paths.has(path)),
  };
}

export function protectedInputChanges(before = {}, after = {}, changed = []) {
  const old = new Set(before.protected ?? []);
  const next = new Set(after.protected ?? []);
  const artifacts = new Set(after.protectedArtifacts ?? []);
  const missing = (after.approvedCommands ?? []).filter(command => {
    if (!command.path || Object.hasOwn(before.inputs ?? {}, command.path) || artifacts.has(command.path)) return false;
    const previous = before.approvedCommands?.find(row => row.command === command.command && row.cwd === command.cwd);
    if (previous) return previous.path === null;
    // Legacy inventories did not record approved argv resolution. Only accept an
    // explicitly missing known analyzer, not an arbitrary new path.
    return before.approvedCommands === undefined &&
      before.tools?.[command.command]?.status === "unavailable" &&
      after.tools?.[command.command]?.path === command.path;
  }).map(command => command.path);
  return changed.filter(path => old.has(path) || next.has(path) && !missing.includes(path));
}
