import {join} from 'node:path';
import {changes,digest,read} from './evidence.mjs';
import {campaignWorkspace,checkpoint} from './refactor-state.mjs';
import {acceptedSubjectTree} from './deferred-prerequisite.mjs';
import {budgetPath,checkerPath,frozenBoundary,same} from './boundary-grant.mjs';
import {checkExecutable} from './contracts-command.mjs';

// Only the strict driver's original shell/supervisor dependencies are visible
// in its offline workspace. A new helper cannot be discovered via scripts/ or PATH.
const drivers=['scripts/gate.sh','scripts/gate-plan.sh','scripts/gate-supervise.py','scripts/gate-lib.sh',
  'scripts/gate-checks.sh','scripts/gate-frontend.sh','scripts/gate-openepm.sh','scripts/gate-services.sh',
  'scripts/gate-db-owner.py','scripts/stop_e2e_processes.py'];

async function originalDrivers(current,dir,tree,frozen,oracle){
  const global=await read(join(dir,'global.json'));
  if(global.source!==current.baseline || digest(JSON.stringify(global.baseline))!==current.baseline)
    throw new Error('Original campaign baseline changed');
  const original=global.baseline.files;
  for(const path of [oracle,checkerPath])if(!same(original[path],frozen.tree.files[path]))
    throw new Error('Refused attempt did not start from the original boundary oracle: '+path);
  const parts=oracle.split('/'), configs=['pytest.ini','.pytest.ini','pytest.toml','.pytest.toml','pyproject.toml','setup.cfg','tox.ini','conftest.py'];
  for(let i=0;i<parts.length;i++)for(const file of configs){
    const path=join(...parts.slice(0,i),file);
    if(!same(original[path],tree.files[path]))throw new Error('Original pytest harness changed: '+path);
  }
  const paths=[];
  for(const path of drivers){
    const old=global.baseline.files[path];
    if(!same(old,tree.files[path]) || old && (!old[0] || (old[1]?.[0]&0o170000)!==0o100000))
      throw new Error('Original boundary verifier input changed: '+path);
    if(old)paths.push(path);
  }
  return paths;
}

async function verifierCustody(current,dir,profile,tree,original,child){
  const {parent,oracle}=profile;
  const accepted=current.results[parent] && await acceptedSubjectTree(current,dir,parent);
  for(const path of [checkerPath,oracle]){
    const value=tree.files[path], before=original[path];
    if(!value || !same(value[0],before[0]) || value[1]?.[0]!==before[1][0] ||
      (current.results[parent] ? !same(accepted?.files[path],value) : child && !same(value,before)))
      throw new Error('Boundary checker or pytest input differs from its authorized checkpoint: '+path);
  }
}

async function subjectCustody(current,dir,profile,tree,frozen,child){
  const {target}=profile, original=frozen.tree.files;
  await verifierCustody(current,dir,profile,tree,original,child);
  const budget=tree.files[budgetPath], before=original[budgetPath];
  if(!budget || !same(budget[0],before[0]) || budget[1]?.[0]!==before[1][0] ||
    !(budget[1][1]===target || child && !current.results[profile.child] && same(budget,before)))
    throw new Error('Expected the exact projected JSON budget from the refused attempt');
  if(current.results[profile.child]){
    const checked=await acceptedSubjectTree(current,dir,profile.child);
    if(!same(checked?.files[budgetPath],budget))throw new Error('Accepted boundary budget checkpoint changed');
  }
}

export async function boundaryInputs(current,entry,tree,required,shell){
  const {directory}=await campaignWorkspace(current.root), profile=entry.boundary;
  const child=entry.milestones[0]===profile.child, frozen=await frozenBoundary(profile);
  await subjectCustody(current,directory,profile,tree,frozen,child);
  if(required && !current.results[entry.milestones[0]]){
    const outside=changes(await checkpoint(directory,current),tree).find(p=>!entry.scope.includes(p));
    if(outside)throw new Error('Restore changes outside the boundary prerequisite: '+outside);
  }
  const revision=current.checkCatalog.revision, test=revision.catalog.findIndex(c=>c.milestones?.includes(profile.parent) && c.type==='functional');
  const python=revision.pins[test].executable;
  await checkExecutable(python);await checkExecutable(shell);
  if(shell.real!=='/usr/bin/bash' || [python.real,python.path].some(p=>p.startsWith(current.root+'/')))
    throw new Error('Expected original external Python and system bash');
  return {catalogInputs:await originalDrivers(current,directory,tree,frozen,profile.oracle),boundaryRuntime:{python,shell}};
}
