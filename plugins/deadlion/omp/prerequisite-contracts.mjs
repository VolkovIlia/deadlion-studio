import {join} from 'node:path';
import {changes,digest,read} from './evidence.mjs';
import {campaignWorkspace,checkpoint} from './refactor-state.mjs';
import {acceptedSubjectTree} from './deferred-prerequisite.mjs';
import {checkScriptInventory,contractsRuntime,scriptFingerprint} from './contracts-command.mjs';
import {contractsOverlay} from './contracts-boundary-overlay.mjs';
import {checkerPath} from './boundary-grant.mjs';

const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const modulePath=/^tests\/(?:[\w.-]+\/)*test_[\w.-]+\.py$/;
export const contractsGate=entry=>entry.type==='artifact' && same(entry.argv,['bash','scripts/gate.sh','contracts']);

// Never make an edited test the only oracle. Select whole, original pytest
// modules (not expressions or hook arguments), including an independent peer.
export function frozenTestGroup(current,row,tree) {
  const revision=current.checkCatalog.revision, [first,last]=row.indices;
  if(row.indices.length!==2 || !contractsGate(revision.catalog[last]))return;
  const check=revision.catalog[first], argv=check.argv, scope=current.steps[row.child].scope;
  if(scope.length!==1 || !same(argv.slice(1,5),['-m','pytest','-n0','-q']))return;
  const files=argv.slice(5), suite=revision.invariantSuites.find(s=>s.cwd==='.' && s.scopes[row.root??row.parent] &&
    s.argvPrefix[0]===argv[0] && same(s.executable,revision.pins[first].executable));
  return suite && files.includes(scope[0]) && files.some(p=>p!==scope[0]) && files.every(p=>modulePath.test(p) &&
    (suite.files[p]?.[0]&0o170000)===0o100000 && same(tree.files[p]?.[1],suite.files[p]));
}

// The code generator is the subject of the contracts gate, not its oracle.
// During the final replay only the exact subject bytes the parent proved may
// differ. A receipt for some other script never authorizes a new gate helper.
async function acceptedSubjects(current,entry,original,tree,directory){
  const parent=entry.projectedScript, result=current.results[parent], allowed=new Set();
  if(!result || !current.results[entry.milestones[0]])return allowed;
  const paths=['scripts/codegen.sh','scripts/codegen-input.py'].filter(p=>result.paths.includes(p) &&
    current.steps[parent].scope.includes(p) && !same(original[p],tree.files[p]));
  if(!paths.length)return allowed;
  const accepted=await acceptedSubjectTree(current,directory,parent);
  for(const p of paths)if(accepted && tree.files[p]?.[1]?.[0]===original[p]?.[1]?.[0] &&
    same(accepted.files[p],tree.files[p]))allowed.add(p);
  return allowed;
}

// Rechecked by catalog selection at review, binding, each verification, and
// final comparison. The shell driver sources siblings; its own pin is not enough.
export async function projectedScriptInputs(current,entry,tree,requireArtifacts,shell){
  const {directory}=await campaignWorkspace(current.root), global=await read(join(directory,'global.json'));
  if(global.source!==current.baseline || digest(JSON.stringify(global.baseline))!==current.baseline)
    throw new Error('Original campaign baseline changed');
  const original=global.baseline.files, paths=Object.keys(original).filter(p=>p.startsWith('scripts/')).sort();
  const allowed=await acceptedSubjects(current,entry,original,tree,directory);
  const overlay=await contractsOverlay(current,directory,entry,original,tree);
  if(overlay)allowed.add(checkerPath); // substituted, never executed from these candidate bytes
  const mismatch=paths.find(p=>!original[p][0] || (original[p][1]?.[0]&0o170000)!==0o100000 ||
    !same(original[p],tree.files[p]) && !allowed.has(p)) ??
    Object.keys(tree.files).find(p=>p.startsWith('scripts/') && !Object.hasOwn(original,p));
  if(!paths.includes(entry.argv[1]) || mismatch)
    throw new Error(`Original scripts/ verifier subtree changed: ${mismatch??entry.argv[1]}. Restore it or independently qualify a new verifier; no inherited gate was run.`);
  await contractsRuntime(current.root,entry.contractPython,shell);
  await checkScriptInventory(current.root,paths);
  if(requireArtifacts && !current.results[entry.milestones[0]]){
    const outside=changes(await checkpoint(directory,current),tree).find(p=>!entry.scope.includes(p));
    if(outside)throw new Error('Restore changes outside the prerequisite before running its approved checks: '+outside);
  }
  return {catalogInputs:paths,contractRuntime:{python:entry.contractPython,shell,
    files:scriptFingerprint(paths.map(p=>tree.files[p][1])),...(overlay && {overlay})}};
}
