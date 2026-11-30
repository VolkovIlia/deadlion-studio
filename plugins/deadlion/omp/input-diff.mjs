function changedKeys(before = {}, after = {}) {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
    .filter(key => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
}

function summary(label, names) {
  if (!names.length) return;
  const suffix = names.length > 8 ? ` (+${names.length - 8} more)` : "";
  return `${label}: ${names.slice(0, 8).join(", ")}${suffix}`;
}

export function inputDifferences(before, after) {
  return [
    before.core !== after.core && "Deadlion Core",
    before.omp !== after.omp && "OMP version",
    summary("verification inputs", changedKeys(before.inputs, after.inputs)),
    summary("analyzers or tools", changedKeys(before.tools, after.tools)),
  ].filter(Boolean);
}
