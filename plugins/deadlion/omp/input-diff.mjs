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

export function inputDifferences(before = {}, after = {}) {
  return [
    before.core !== after.core && "Deadlion Core",
    summary("verification inputs", changedKeys(before.inputs, after.inputs)),
    summary("analyzers or tools", changedKeys(analyzers(before.tools), analyzers(after.tools))),
  ].filter(Boolean);
}
