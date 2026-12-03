import { basename } from "node:path";

export const npmWitnessSource = "npm witness test summary";

export function testResult(argv, output, requireCount = false) {
  const command = basename(argv[0]);
  const pytest = /^(?:py\.test|pytest)(?:-[\d.]+)?$/.test(command) ||
    /^(?:python|pypy)/.test(command) && argv.includes("-m") && argv.includes("pytest");
  const text = output.replace(/\x1b\[[\d;]*m/g, "");
  if (/^(?:true|echo|printf|:)$/.test(command)) return { source: "no-op", passed: 0, incomplete: true };
  if (command === "npm" && requireCount === "interface") return npmWitnessSummary(text);
  if (command === "cargo") return cargoSummary(text);
  if (command === "go" && argv.includes("-json")) return goSummary(text);
  if (/^# (?:tests|pass) \d+/m.test(text)) return tapSummary(text);
  if (pytest) return selectedPytestSummary(text,argv,requireCount);
  if (!requireCount && !/\bTests(?: run)?:/.test(text) && command !== "go")
    return { source: "operator-attested", incomplete: false };
  return runnerSummary(text);
}

function selectedPytestSummary(text,argv,requireCount) {
  const select=argv.indexOf("-k");
  if (requireCount === "catalog" && select>=0 && argv[select+1])
    return pytestSummary(text.replace(/\b\d+ deselected\b/g, ""));
  return pytestSummary(text);
}

function pytestSummary(text) {
  const summary = runnerSummary(text);
  // Pytest -v/-vv emits complete node ids. A quiet run can still provide
  // general functional counts but never named invariant evidence.
  const rows = [...text.matchAll(/^([^\r\n]+?::[^\r\n]+?)\s+(PASSED|FAILED|SKIPPED|XFAIL|XPASS|ERROR)(?:\s+\[\s*\d+%\])?\s*$/gm)];
  const passedNames = rows.filter(row=>row[2]==="PASSED").map(row=>row[1].trim());
  const consistent = passedNames.length===summary.passed && new Set(passedNames).size===passedNames.length &&
    rows.every(row=>row[2]==="PASSED");
  return { ...summary, ...(consistent ? {passedNames} : {}) };
}

function cargoSummary(text) {
  const rows = [...text.matchAll(/^test (.+?) \.\.\. (ok|ignored|FAILED|.+)$/gm)];
  const passedNames = rows.filter(([, , result]) => result === "ok").map(([, name]) => name);
  const skippedNames = rows.filter(([, , result]) => result === "ignored" || result.startsWith("ignored,"))
    .map(([, name]) => name);
  const summary = runnerSummary(text);
  const failed = rows.some(([, , result]) => result === "FAILED" || result.startsWith("FAILED,")) ||
    /test result: FAILED|\b[1-9]\d* (?:failed|errors?)\b/i.test(text);
  return { ...summary, incomplete: skippedNames.length > 0 || failed, source: "Rust test harness", passedNames, skippedNames };
}

export function composeTestEvidence(policy, checks) {
  const groups = new Map();
  for (const step of policy.checks ?? []) {
    if (!step.testGroup) continue;
    const entries = groups.get(step.testGroup) ?? [];
    entries.push(step);
    groups.set(step.testGroup, entries);
  }
  return [...groups].map(([group, steps]) => composeGroupEvidence(group, steps, checks)).filter(Boolean);
}

function composeGroupEvidence(group, steps, checks) {
  const base = steps.find(step => step.expectedSkipped);
  const audit = steps.find(step => step.verifiesSkipped);
  if (!complementarySteps(base, audit)) return;
  const baseCheck = checks.find(check => check.name === "plan: " + base.name);
  const auditCheck = checks.find(check => check.name === "plan: " + audit.name);
  if (!successfulStages(baseCheck, auditCheck, base, audit, group)) return;
  const baseStats = testResult(base.argv, baseCheck.data.stdout + "\n" + baseCheck.data.stderr, true);
  const auditStats = testResult(audit.argv, auditCheck.data.stdout + "\n" + auditCheck.data.stderr, true);
  if (!completeAudit(baseStats, auditStats, base.expectedSkipped)) return;
  return { name: "composed functional suite " + group, status: "PASS",
    coverage: { type: "functional", paths: base.scope, scopeBasis: "composed approved split suite",
      argv: base.argv, execution: { expectedSkipped: base.expectedSkipped,
        observedSkipped: baseStats.skippedNames,
        verifiedSkipped: base.expectedSkipped.filter(name => auditStats.passedNames.includes(name)) },
      checks: [baseCheck.name, auditCheck.name] } };
}

function complementarySteps(base, audit) {
  return base && audit && sameItems(base.expectedSkipped, audit.verifiesSkipped) &&
    sameItems(base.scope, audit.scope) && (base.cwd ?? ".") === (audit.cwd ?? ".") &&
    sameCargoAudit(base.argv, audit.argv);
}

export function sameCargoAudit(base, audit) {
  if (!Array.isArray(base) || !Array.isArray(audit) || basename(base[0] ?? "") !== "cargo") return false;
  const normal = base.indexOf("--");
  const split = audit.indexOf("--");
  if (split < 0 || !audit.slice(split + 1).includes("--ignored")) return false;
  const cargoArgs = normal < 0 ? base : base.slice(0, normal);
  const harnessArgs = normal < 0 ? [] : base.slice(normal + 1);
  const auditArgs = audit.slice(split + 1);
  return !harnessArgs.includes("--ignored") && auditArgs.filter(arg => arg === "--ignored").length === 1 &&
    JSON.stringify(cargoArgs) === JSON.stringify(audit.slice(0, split)) &&
    JSON.stringify(harnessArgs) === JSON.stringify(auditArgs.filter(arg => arg !== "--ignored"));
}

function successfulStages(baseCheck, auditCheck, base, audit, group) {
  return baseCheck?.status === "WARNING" && auditCheck?.status === "PASS" &&
    baseCheck.data?.code === 0 && auditCheck.data?.code === 0 &&
    matchesStage(baseCheck, base, group, "base") && matchesStage(auditCheck, audit, group, "audit");
}

function completeAudit(baseStats, auditStats, expected) {
  const baseNames = [...baseStats.passedNames ?? [], ...baseStats.skippedNames ?? []];
  return baseStats.passed > 0 && auditStats.passed > 0 && !auditStats.incomplete &&
    sameItems(baseStats.skippedNames, expected) &&
    expected.every(name => baseNames.filter(item => item === name).length === 1 &&
      auditStats.passedNames.filter(item => item === name).length === 1);
}

const sameItems = (left, right) => Array.isArray(left) && Array.isArray(right) &&
  JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());

function matchesStage(check, step, group, role) {
  return check.coverage?.type === "test-stage" && check.coverage.role === role &&
    check.coverage.testGroup === group && JSON.stringify(check.coverage.paths) === JSON.stringify(step.scope) &&
    JSON.stringify(check.coverage.argv) === JSON.stringify(step.argv);
}

function npmWitnessSummary(text) {
  const source = npmWitnessSource;
  const lines = text.match(/^[ \t]*Tests(?::|[ \t])[^\r\n]*/gm);
  if (lines) {
    const line = lines.length === 1 ? lines[0].trim() : "";
    const counts = /^Tests\s+(\d+) passed \((\d+)\)$/.exec(line) ??
      /^Tests:\s+(\d+) passed,\s+(\d+) total$/.exec(line);
    const passed = Number(counts?.[1] ?? 0);
    const partialSuite = /^[ \t]*(?:Test Files|Test Suites:)[^\n]*\b[1-9]\d* (?:skipped|failed|todo|pending)\b/im.test(text);
    return {source, passed, incomplete: !passed || passed !== Number(counts?.[2]) || partialSuite};
  }
  const totals = [...text.matchAll(/^# tests (\d+)\r?$/gm)];
  const passes = [...text.matchAll(/^# pass (\d+)\r?$/gm)];
  const passed = passes.length === 1 ? Number(passes[0][1]) : 0;
  const partial = /^# (?:skip(?:ped)?|todo|fail|cancelled) [1-9]\d*\b|^not ok\b/m.test(text);
  return {source, passed, incomplete: partial || !passed || totals.length !== 1 || passed !== Number(totals[0][1])};
}

function tapSummary(text) {
  const count = name => [...text.matchAll(new RegExp("^# " + name + " (\\d+)", "gm"))]
    .reduce((total, [, value]) => total + Number(value), 0);
  return { source: "TAP summary", passed: count("pass"),
    incomplete: count("skip(?:ped)?") + count("todo") + count("fail") + count("cancelled") > 0 };
}

function runnerSummary(text) {
  const passed = [...text.matchAll(/\b(\d+) passed\b/g)].reduce((sum, match) => sum + Number(match[1]), 0);
  const goPackages = [...text.matchAll(/^ok\s+\S+\s+[\d.]+s/gm)].length;
  const maven = [...text.matchAll(/Tests run: (\d+), Failures: 0, Errors: 0, Skipped: 0/g)];
  return { source: "runner summary", passed: passed + goPackages + maven.reduce((sum, match) => sum + Number(match[1]), 0),
    incomplete: /\b[1-9]\d* (?:skipped|ignored|deselected|filtered out|xfailed|xpassed|failed|errors?)\b|Skipped: [1-9]|^ok\s+\S+\s+\(cached\)/im.test(text) };
}

function goSummary(text) {
  let passed = 0;
  let incomplete = false;
  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) continue;
    let event;
    try { event = JSON.parse(line); } catch { return { source: "Go JSON", passed, incomplete: true }; }
    if (event.Test && event.Action === "pass") passed++;
    if (event.Test && event.Action === "skip" || event.Action === "fail") incomplete = true;
  }
  return { source: "Go JSON", passed, incomplete };
}
