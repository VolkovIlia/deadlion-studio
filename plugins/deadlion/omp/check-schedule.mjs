// Scheduling is independent of evidence scope. Only operator policy may set it.
// An eligibleFrom milestone is the earliest point at which the check may run.
// A completed start milestone also enables checks on later independent branches.
export function scheduledChecks(policy) {
  return (policy.checks ?? []).filter(check => check.eligibleFrom !== undefined);
}

export function prerequisiteSet(steps, id) {
  const seen = new Set(), pending = [id];
  while (pending.length) {
    const next = pending.pop();
    if (seen.has(next)) continue;
    if (!Object.hasOwn(steps, next)) throw new Error("Unknown milestone " + next);
    seen.add(next);
    pending.push(...steps[next].depends);
  }
  return seen;
}

export function validateCheckSchedule(policy, steps) {
  const scheduled = scheduledChecks(policy);
  if (!scheduled.length) return;
  const byName = new Map(scheduled.map(check => ["plan: " + check.name, check]));
  for (const check of scheduled) {
    if (!Object.hasOwn(steps, check.eligibleFrom))
      throw Object.assign(new Error("Check " + check.name + " has unknown eligibleFrom milestone " + check.eligibleFrom),
        { milestone: check.eligibleFrom, scope: check.scope });
  }
  for (const step of Object.values(steps)) {
    const required = step.checks.filter(name => byName.has(name));
    if (!required.length) continue;
    const prerequisites = prerequisiteSet(steps, step.id);
    for (const name of required) {
      const first = byName.get(name).eligibleFrom;
      if (!prerequisites.has(first))
        throw Object.assign(new Error("Milestone " + step.id + " requires " + name +
          " before eligibleFrom " + first + "; add the approved prerequisite or fix the schedule"),
          { milestone: step.id, scope: step.scope });
    }
  }
}

export function eligibleScheduledNames(policy, steps, id, results = {}) {
  const scheduled = scheduledChecks(policy);
  if (!scheduled.length) return [];
  const prerequisites = prerequisiteSet(steps, id);
  return scheduled.filter(check => prerequisites.has(check.eligibleFrom) ||
    Object.hasOwn(results, check.eligibleFrom)).map(check => check.name).sort();
}

export function checkEligible(task, check) {
  if (check.eligibleFrom === undefined || task.refactorFinal) return true;
  if (task.refactor) {
    if (!Array.isArray(task.refactor.eligibleChecks))
      throw new Error("Milestone check schedule is unavailable; resume the approved campaign");
    return task.refactor.eligibleChecks.includes(check.name);
  }
  // The original baseline is not the final candidate and may legitimately
  // lack later test targets. Ordinary non-campaign verification runs all checks.
  return !task.baselineCapture;
}
