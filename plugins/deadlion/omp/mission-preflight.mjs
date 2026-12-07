import { dirname, join, resolve } from 'node:path';
import { applicableScope, areaClassifier, contains, contractCoverage, coversComponent, coversPath, requiresCoverage, verificationMetadata } from './coverage.mjs';
import { eligibleScheduledNames, validateCheckSchedule } from './check-schedule.mjs';
import { digest, read } from './evidence.mjs';
import { invariantRisk } from './gate.mjs';
import { execute } from './process.mjs';
import { unresolvedConstraints } from './refactor-constraints.mjs';
import { baseCampaignPolicy, catalogApplies, catalogForSteps, delegatedInvariantStages } from './campaign-check-catalog.mjs';
import {replaceableSuite,replacementRecords} from './catalog-replacements.mjs';

const newStart = 'Inspect checks with deadlion_verify action=setup. If new host execution or scope is needed, use action=approve_setup for the native decision. After approved setup changes, use action=new then action=campaign with the plan. Never replace pinned policy or claim unknown root coverage.';
const artifactAction = 'An exact executable artifact check needs approved scope and behavior, not a presence check. ' + newStart;
export const bindingAdvice = 'Only if an independent delegated baseline pytest test demonstrates the obligation, call the native deadlion_verify action=bind_invariant with milestone, path, obligation, exact node and reason. Registration is not PASS; the named test must pass. If none does, leave the obligation NOT VERIFIED and report the missing behavior.';
const planClaim = check => ({ ...check, paths: check.scope, exact: check.type === 'artifact',
  name:'plan: '+check.name, type:check.type === 'invariant' ? 'functional' : check.type });
const oracle = (contract, cwd, root) => ({...contractCoverage(contract.benchmark,cwd,root,contract.workload),type:'oracle'});

// Read the frozen contract, never a candidate's edited proposal or benchmark program.
async function contracts(task, files, signal) {
  if (task.approved) return [oracle(await read(task.approved),task.candidate,task.root)];
  if (!task.base || task.contract) return [];
  const claims=[];
  for (const path of Object.keys(files).filter(p=>/^\.performance\/.+\/contract\.json$/.test(p))) {
    const result=await execute(['git','show',task.base+':'+path],{cwd:task.root,timeout:3000,signal});
    if (result.code) continue; // Untracked/candidate-only contracts never authorize work.
    let contract;
    try { contract=JSON.parse(result.stdout); } catch (error) { if (error instanceof SyntaxError) continue; throw error; }
    if (!contract?.benchmark) continue;
    claims.push(oracle(contract,resolve(task.root,contract.benchmark?.candidate_root ?? dirname(path)),task.root));
  }
  return claims.filter(claim=>claim.exact);
}

function scopePaths(scope, files) {
  const paths=new Set();
  for (const entry of scope) {
    if (Object.hasOwn(files,entry)) { paths.add(entry); continue; }
    const members=Object.keys(files).filter(path=>contains(entry,path));
    if (!members.length) paths.add(entry); // Includes files a later milestone intends to add.
    for (const path of members) paths.add(path);
  }
  return [...paths];
}

function interfaceGap(row,supporting,claims) {
  if (!row.interface) return '';
  const uncovered=row.affectedComponents.filter(component=>!supporting.some(c=>coversComponent(row,c,component)));
  if (!uncovered.length) return ' for the shared interface (no complete set of component checks from one review)';
  const fileCheck=claims.find(c=>c.paths?.includes(row.path) && !supporting.includes(c));
  const detail=fileCheck ? fileCheck.name+' declares file scope, not the missing component coverage' : 'file-only scope is insufficient';
  return ' for the shared interface (uncovered components: '+uncovered.join(', ')+'; '+detail+')';
}

function missingScope(row, delayed, supporting, claims) {
  if (verificationMetadata(row.path)) return ['exact executable artifact check', 'artifact'];
  const later=applicableScope(row,delayed).supporting.map(c=>`${c.name} eligibleFrom ${c.eligibleFrom}`);
  return ['scoped functional check or workload oracle' +
    interfaceGap(row,supporting,claims) +
    (later.length?' (not yet eligible: '+later.join('; ')+')':''), later.length ? 'scheduled' : 'functional'];
}

async function stageNeeds(task, steps, step, results, files, classify, oracles, signal) {
  const paths=scopePaths(step.scope,files);
  const area=paths.map(classify);
  const eligible=new Set(eligibleScheduledNames(task.policy,steps,step.id,results));
  const checks=(task.policy.checks ?? []).filter(c=>c.eligibleFrom === undefined || eligible.has(c.name));
  const claims=checks.filter(c=>['artifact','invariant','functional'].includes(c.type)).map(planClaim);
  const delayed=(task.policy.checks ?? []).filter(c=>c.eligibleFrom && !eligible.has(c.name) &&
    ['invariant','functional'].includes(c.type)).map(planClaim);
  if (task.policy.tests) claims.push({name:'functional tests',type:'functional',paths:task.policy.testsScope,argv:task.policy.tests});
  const missing=new Map();
  const need=(path,kind,category='requirement')=>missing.set(`${step.id} → ${path} → ${kind}`,category);
  for (const name of unresolvedConstraints(step,{...task,policy:{...task.policy,checks}})) need(step.scope.join(', '),name);
  if (step.checks.includes('approved contracts') && (task.contract || !oracles.length)) need(step.scope.join(', '),'approved contracts');
  const allClaims=[...claims,...oracles];
  const required=claims.filter(c=>step.checks.includes(c.name));
  for (const row of area.filter(requiresCoverage)) {
    const { supporting,covered }=applicableScope(row,allClaims);
    if (!covered) need(row.path,...missingScope(row,delayed,supporting,claims));
    for (const claim of required)
      if (!coversPath(claim,row.path)) need(row.path,claim.name+' scope');
    if (needsPerformance(task,row,supporting,oracles)) need(row.path,'approved performance contract');
  }
  await needInvariants(task,paths,checks,signal,(path,obligation)=>
    need(path,'named invariant '+obligation,{milestone:step.id,path,obligation}));
  return missing;
}

function needsPerformance(task,row,supporting,oracles) {
  return task.policy.performancePaths?.some(p=>contains(p,row.path)) && !supporting.some(c=>c.type==='oracle') ||
    task.mode && task.mode!=='Standard' && !task.route?.algorithmicOnly && !oracles.length;
}

async function needInvariants(task,paths,checks,signal,need) {
  for (const row of await invariantRisk(task,paths,{signal},{declarationsOnly:true}))
    for (const id of row.obligations) if (!checks.some(c=>c.type==='invariant' && c.scope.some(scope=>contains(scope,row.path)) &&
      typeof c.obligations?.[id]==='string' && c.invariants.includes(c.obligations[id]))) need(row.path,id);
}

async function planPreflight(task, steps, candidates, results, tree, signal, catalog) {
  try { validateCheckSchedule(task.policy,steps); }
  catch (error) {
    if (!error.milestone) throw error;
    return {eligible:[], missing:[`${error.milestone} → ${error.scope?.join(', ')} → ${error.message}`],
      action:'Correct the plan prerequisite or obtain operator approval for a new task with the correct schedule.'};
  }
  const classify=areaClassifier(Object.keys(tree.files));
  const oracles=await contracts(task,tree.files,signal);
  const eligible=[], gaps=new Map(), catalogMissing=[];
  for (const step of candidates) {
    signal?.throwIfAborted();
    const additions=catalog?.checks.filter(check=>catalogApplies(check,step));
    const scoped=additions?.length ? {...task,policy:{...task.policy,checks:[...task.policy.checks??[],...additions]}} : task;
    const needs=await stageNeeds(scoped,steps,step,results,tree.files,classify,oracles,signal);
    for(const {entry,reason,step:id} of catalog?.missing??[])
      if(id ? id===step.id : catalogApplies(entry,step)) {
        const message=`${step.id} → ${entry.scope.join(', ')} → ${reason}`;
        catalogMissing.push(message);
        needs.set(message,'requirement');
      }
    if (!needs.size) eligible.push(step);
    for (const [message, kind] of needs) gaps.set(message,kind);
  }
  const result=preflightResult(eligible,gaps,catalog);
  if(catalogMissing.length) result.catalogMissing=[...new Set(catalogMissing)];
  return result;
}

function preflightResult(eligible,gaps,catalog) {
  const categories=new Set(gaps.values());
  const action=categories.has('scheduled') ?
    'Review the prerequisites for the scheduled checks. '+newStart :
    categories.size===1 && categories.has('artifact') ? artifactAction : newStart;
  const obligations=catalog ? [...categories].filter(value=>typeof value==='object') : [];
  return {eligible,missing:[...gaps.keys()],action,...(obligations.length && {obligations})};
}

export function preflightText({missing,action,catalogMissing=[]}) {
  const rows=[...missing,...catalogMissing.filter(row=>!missing.includes(row))];
  return ['Mission preflight · WAITING · NOT VERIFIED',...rows,'Next: '+action].join('\n');
}

export async function campaignPreflight(current,directory,candidates,tree,signal,inputs) {
  if (!candidates.length) return {eligible:[],missing:[]};
  const global=inputs?.global ?? await read(join(directory,'global.json'));
  const origin=inputs?.origin ?? await read(join(global.baselineTask,'task.json'));
  if (origin.baselineHash!==current.baseline || global.source!==current.baseline || origin.root!==current.root)
    throw new Error('Original preflight inputs no longer match the campaign');
  const policy=current.artifactPolicy?.revisions.at(-1)?.after ?? baseCampaignPolicy(origin);
  const catalog=await catalogForSteps(current,candidates,tree);
  const {obligations,...proof}=await planPreflight({...origin,policy},current.steps,candidates,current.results,tree,signal,catalog);
  if(obligations) {
    const allowed=await delegatedInvariantStages(current,candidates,tree);
    const bindable=obligations.filter(row=>allowed.has(row.milestone));
    if(bindable.length)proof.bindable=bindable;
  }
  if (proof.missing.length) proof.action=campaignAction(current,proof,candidates);
  return proof;
}

function campaignAction(current,proof,candidates) {
  const eligible=new Set(proof.eligible.map(step=>step.id));
  const next=[eligible.size ? 'Eligible candidates: '+[...eligible].join(', ')+'.' : 'No candidate milestone is eligible for implementation.'];
  if (!current.checkCatalog) {
    next.push('Inspect registered checks with deadlion_verify action=plan_checks. Use action=approve_checks for a genuine new execution or scope decision. Unsupported commands or missing contracts remain NOT VERIFIED.');
    return next.join(' ');
  }
  const replacements=replacementRecords(current);
  const refused=candidates.filter(step=>current.checkCatalog.revision.refusals?.[step.id] && !replacements.has(step.id));
  if(refused.length)next.push('The registered Verify commands for '+refused.map(s=>s.id).join(', ')+
    ' have no scoped execution authority. Leave those milestones NOT VERIFIED; continue independent eligible work. Neither a component result nor a successful command elsewhere establishes their coverage.');
  if(refused.some(replaceableSuite))next.push('For a single concrete source file with an independent original test, preview action=plan_checks with milestone, path and the exact pytest node. If the authority is not externally pinned, action=approve_checks can request a native decision to replace that one suite. The original suite stays NOT RUN.');
  if(refused.length===candidates.length)return next.join(' ');
  const declarations=current.checkCatalog.revision.declarations;
  const added=candidates.filter(step=>!eligible.has(step.id) && !Object.hasOwn(declarations,step.id)).map(step=>step.id);
  if (added.length) next.push(added.join(', ')+' not named in the original grant. On owner continuation at the clean checkpoint, a technical substep may inherit its failed parent’s exact pinned native checks inside a narrower scope. A same-module test split needs authenticated parent evidence and the entire original pytest and contracts group. Review unsupported selections with deadlion_verify action=plan_checks.');
  if (proof.bindable) {
    const ids=new Set(proof.bindable.map(row=>row.milestone));
    next.push('Delegated invariant scope: '+[...ids].join(', ')+'.',bindingAdvice);
  }
  next.push('For a shared interface, preview a review with plan_checks, milestone, path and components (JSON mapping every component root to a relevant original functional check name). Do not claim consumer coverage from a producer test. Leave unsupported gaps NOT VERIFIED.');
  return next.join(' ');
}

export async function missionPreflight(task,steps,signal,baseline) {
  const tree=baseline??await read(join(task.directory,'baseline.json'));
  if (digest(JSON.stringify(tree))!==task.baselineHash) throw new Error('Original preflight snapshot changed');
  return planPreflight(task,steps,Object.values(steps),{},tree,signal);
}

// dl-size and dl-budget report measured debt with exit 1. The campaign captures those
// metrics and ratchets them; infrastructure errors and every functional failure still block.
export function baselineProblem(report, policy, steps) {
  if (report.status==='PASS') return;
  const failures=report.failures?.filter(row=>!(row.status==='FAIL' && ['dl-size','dl-budget'].includes(row.name)));
  if (report.failures?.length && !failures.length) return;
  const details=failures?.map(row=>{
    const scope=row.name==='functional tests' ? policy.testsScope :
      policy.checks?.find(check=>'plan: '+check.name===row.name)?.scope;
    const stages=Object.values(steps).filter(step=>step.checks.includes(row.name) ||
      scope?.some(path=>step.scope.some(entry=>contains(path,entry) || contains(entry,path))));
    const targets=stages.map(step=>step.id+' → '+step.scope.join(', ')).join('; ');
    return `${targets ? targets+' → ' : ''}${row.name}: ${row.status} ${row.reason ?? ''}`;
  });
  return 'Baseline → '+(details?.join('\n') || report.reason || report.status);
}
