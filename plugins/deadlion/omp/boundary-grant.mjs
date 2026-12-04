import {basename,dirname,join} from 'node:path';
import {loadCheckpointBytes,readBundle} from './candidate-bundle.mjs';
import {changes,digest,stateHome} from './evidence.mjs';
import {boundaryBudgetProof} from './boundary-budget.mjs';

export const budgetPath='tests/module-shim-baseline.json', checkerPath='scripts/check-module-boundaries.py';
export const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const hash=value=>digest(JSON.stringify(value));
const regular=row=>row?.[0] && (row[1]?.[0]&0o170000)===0o100000;
export const boundaryGate=c=>c?.type==='artifact' && same(c.argv,['bash','scripts/gate.sh','boundaries']);

// This profile has exactly one data subject, one strict checker and one whole
// originally delegated test module. Neither argv nor scope is parsed from prose.
export function boundaryShape(step,parent,revision,indices){
  const [suite,gate]=indices.map(i=>revision.catalog[i]);
  const oracle=suite.argv[5];
  return indices.length===2 && boundaryGate(gate) && same(suite.argv.slice(1,5),['-m','pytest','-n0','-q']) &&
    suite.argv.length===6 && /^tests\/(?:[\w.-]+\/)*test_[\w.-]+\.py$/.test(oracle) &&
    [suite,gate].every((c,i)=>c.name===`${parent.id} Verify ${i+1}` && c.cwd==='.' && same(c.scope,parent.scope)) &&
    parent.scope.length===3 && [budgetPath,checkerPath,oracle].every(p=>parent.scope.includes(p)) &&
    same(step.scope,[budgetPath]) && same(parent.depends.filter(id=>id!==step.id),step.depends) &&
    revision.invariantSuites.some(s=>s.cwd==='.' && s.scopes[parent.id] && s.argvPrefix[0]===suite.argv[0] &&
      same(s.executable,revision.pins[indices[0]].executable) && s.files[oracle]);
}

function refusedChecks(gate,checks,prior){
  const [suite,artifact]=checks.map(c=>gate.checks.find(e=>e.name==='plan: '+c.name));
  const missing=gate.paths.filter(p=>p!==checkerPath).join(', ');
  return suite?.status==='NOT VERIFIED' && suite.reason==='Differential proof needs an explicit pytest target and scoped frozen production inputs' &&
    gate.checks.some(c=>c.name==='tests changed with production code' && c.status==='NOT VERIFIED' &&
      c.reason==='No frozen regression proof for the changed test bytes: '+missing) &&
    artifact?.status==='PASS' && artifact.executed===true && artifact.data?.code===0 &&
    same(artifact.coverage?.argv,checks[1].argv) && same(artifact.coverage.paths,prior.scope) && artifact.coverage.exact===true;
}

function matchingRefusal(current,row,{task,gate},checks){
  const prior={...current.steps[row.parent],depends:current.steps[row.child].depends}, paths=[...prior.scope].sort();
  const policy=gate.policy.checks.filter(c=>c.campaignCatalog && c.milestones?.includes(row.parent));
  if(gate.status!=='NOT VERIFIED' || task.last.status!==gate.status || task.last.source!==gate.source ||
    gate.receiptScope.task!==task.id || gate.receiptScope.baselineHash!==task.baselineHash ||
    !same(gate.paths,paths) || !same(gate.receiptScope.changedPaths,paths) || !same(task.refactor.step,prior) ||
    checks.length!==2 || !same(policy,checks))return false;
  return refusedChecks(gate,checks,prior);
}

function boundBundle(m,task,gate,parent){
  return m.task===task.id && m.milestone===parent && m.checkpoint===task.baselineHash && hash(m.base)===m.checkpoint &&
    hash(m.candidate)===gate.source && same(changes(m.base,m.candidate),gate.paths) && same(m.paths,gate.paths);
}

export async function boundaryOrigin(current,dir,row,refusal,tree,checks){
  if(!matchingRefusal(current,row,refusal,checks))return;
  const {task,gate}=refusal, frozen=await loadCheckpointBytes(task.directory,task.baselineHash);
  const oracle=checks[0].argv[5], scope=current.steps[row.parent].scope;
  if(!scope.every(p=>regular(tree.files[p]) && same(frozen.tree.files[p],tree.files[p])))return;
  const revision=current.checkCatalog.revision;
  if(!revision.invariantSuites.some(s=>s.scopes[row.parent] && s.argvPrefix[0]===checks[0].argv[0] &&
    same(s.executable,revision.pins[row.indices[0]].executable) && same(s.files[oracle],tree.files[oracle][1])))return;
  for(const bundle of current.candidates?.[row.parent]??[]){
    if(dirname(bundle)!==join(dir,'candidates') || !/^[a-f0-9-]{36}$/.test(basename(bundle)))continue;
    const {manifest:m,blobs}=await readBundle(bundle);
    if(!boundBundle(m,task,gate,row.parent))continue;
    const before=tree.files[budgetPath][1], after=m.candidate.files[budgetPath][1];
    if(after?.[0]!==before[0])continue;
    // A well-preserved failed candidate can still propose an invalid budget.
    // It gets no grant; independent ready siblings remain selectable.
    const proof=await boundaryBudgetProof(frozen.blobs.get(before[1]),blobs.get(after[1])).catch(()=>null);
    if(proof?.changedModules.length)return {task:task.id,checkpoint:task.baselineHash,target:after[1],oracle};
  }
}

export async function frozenBoundary(profile){
  if(!/^[a-f0-9-]{36}$/.test(profile.task))throw new Error('Invalid boundary checkpoint task');
  return loadCheckpointBytes(join(stateHome(),profile.task),profile.checkpoint);
}
