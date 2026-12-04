import { basename } from "node:path";
import { contains, documentation, executedInterfaceWitness } from "./coverage.mjs";
import { catalogApplies } from "./campaign-check-catalog.mjs";

export { unresolvedConstraints, verifyConstraints };

export function hasMilestoneRequirements(task) {
  return task.refactor && (task.refactor.step.checks.length || task.policy.checks?.some(check=>check.campaignCatalog));
}

function unresolvedConstraints(step, task) {
  const checks = new Set((task.policy.checks ?? []).map(check => "plan: " + check.name));
  if (task.policy.tests && task.policy.testsScope) checks.add("functional tests");
  if (Object.keys(task.policy.profile?.max ?? {}).length) checks.add("trusted profile");
  if (task.approved) checks.add("performance contract");
  if (task.base) checks.add("approved contracts");
  if ([task.policy.protectedPaths, task.policy.verificationInputs].some(paths => paths?.length))
    checks.add("protected verification inputs");
  checks.add("structural ratchet");
  excludeUnverifiable(step, task, checks);
  return [...step.unsupported, ...step.checks.filter(name => !checks.has(name))];
}

function excludeUnverifiable(step, task, checks) {
  for (const name of step.required ?? []) {
    if (!name.startsWith("plan: ")) continue;
    const command = task.policy.checks?.find(check => name === "plan: " + check.name);
    if (!command?.type || command.type === "policy" || /^(?:true|echo|printf|:)$/.test(basename(command.argv[0])))
      checks.delete(name);
  }
}

function verifyConstraints(step, task, paths, checks) {
  const missing = unresolvedConstraints(step, task);
  const scope = paths.filter(path => !documentation(path) && step.scope.some(allowed => contains(allowed, path)));
  for (const name of step.checks) {
    const policyCheck = task.policy.checks?.find(item => name === "plan: " + item.name);
    const check = policyCheck?.testGroup ?
      checks.find(item => item.name === "composed functional suite " + policyCheck.testGroup && item.status === "PASS") :
      checks.find(item => item.name === name && item.status === "PASS");
    if (!matchesConstraint(name, check, scope.length ? scope : step.scope, task)) missing.push(name);
  }
  const requirements=new Set(step.checks);
  for(const command of task.policy.checks??[]) {
    if (!command.campaignCatalog || !catalogApplies(command,step)) continue;
    const name="plan: "+command.name;
    requirements.add(name);
    if (command.interfaceWitness && !paths.includes(command.interfaceWitness.path))
      missing.push("Expected changed interface: " + command.interfaceWitness.path);
    const row=checks.find(c=>c.name===name && c.status==="PASS" && c.executed && c.data?.code===0);
    if (!matchesCatalogEvidence(command,row)) missing.push(name);
  }
  const unique = [...new Set(missing)];
  if (unique.length) checks.push({ name: "required constraints " + step.id, status: "NOT VERIFIED",
    reason: unique.join(", ") });
  else if (requirements.size) checks.push({ name: "required constraints " + step.id, status: "PASS",
    requirements: [...requirements], paths: paths.filter(path => step.scope.some(scope => contains(scope, path))) });
}

function matchesCatalogEvidence(command,row) {
  const proof=row?.coverage;
  const type=command.type==="invariant" ? "functional" : command.type;
  if (proof?.type!==type || JSON.stringify(proof.argv)!==JSON.stringify(command.argv) ||
      JSON.stringify(proof.paths)!==JSON.stringify(command.scope)) return false;
  if(command.boundary){
    const {parent,target,checkpoint}=command.boundary, resumed=command.milestones[0]===parent;
    if(command.type==='functional' && (proof.execution?.source!=='pytest phase report' || resumed && !row.testRevision?.red?.nodes?.length))return false;
    const budget=row.boundaryBudget;
    if(command.type==='artifact' && (budget?.originalGate!==0 || resumed && budget.candidateGate!==0 ||
      budget.after!==target || budget.checkpoint!==checkpoint || !budget.changedModules.length))return false;
  }
  if (command.interfaceWitness !== undefined || proof.interfaceWitness !== undefined)
    return command.type === "functional" && command.interfaceWitness !== undefined && executedInterfaceWitness(row, command.interfaceWitness);
  return matchesCatalogResult(command, proof);
}

function matchesCatalogResult(command, proof) {
  if (command.type==="artifact") return proof.exact===true && proof.requirement===command.requirement && proof.execution?.exitCode===0;
  if (command.type==="invariant" && (JSON.stringify(proof.obligations)!==JSON.stringify(command.obligations) ||
      JSON.stringify(proof.execution?.passedNames)!==JSON.stringify(command.invariants))) return false;
  return Number.isSafeInteger(proof.execution?.passed) && proof.execution.passed>0 && !proof.execution.incomplete;
}

function matchesConstraint(name, check, paths, task) {
  if (!check) return false;
  if (name === "trusted profile")
    return Object.keys(task.policy.profile?.max ?? {}).every(key => Number.isFinite(check.data?.metrics?.[key]));
  if (name === "performance contract") return check.data?.status === "VERIFIED";
  if (name === "approved contracts") return check.data?.status === "VERIFIED" &&
    Boolean(check.data.contracts?.length) && check.data.contracts.every(contract => contract.status === "VERIFIED");
  if (["functional", "artifact"].includes(check.coverage?.type))
    return paths.every(path => check.coverage.paths?.some(scope =>
      check.coverage.exact ? scope === path : contains(scope, path)));
  if (name.startsWith("plan: ")) {
    const policy = task.policy.checks?.find(item => name === "plan: " + item.name);
    return Boolean(policy && JSON.stringify(policy.argv) === JSON.stringify(check.coverage?.argv));
  }
  return true;
}
