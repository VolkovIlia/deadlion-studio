import {mkdir,readFile,unlink,writeFile} from 'node:fs/promises';
import {join,resolve,relative,sep} from 'node:path';
import {homedir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {loadCheckpointBytes,readBundle} from './candidate-bundle.mjs';
import {execute} from './process.mjs';
import {contains,scopeList} from './coverage.mjs';
import {changes,digest,read} from './evidence.mjs';
import {state} from './refactor-state.mjs';
import {explicitPytestFiles} from './plan-check-proposal.mjs';
import {runPytestCapsule} from './pytest-capsule.mjs';
import {withScratch} from './scratch.mjs';
import {testImages,withTestServices} from './pytest-services.mjs';

const copier=fileURLToPath(new URL('./pytest_workspace.py',import.meta.url));
const regular=identity=>Number.isInteger(identity?.[0]) && identity[0]>=0o100000 && identity[0]<=0o100777;
const identityAt=(tree,path)=>tree.files[path]?.[1];
const sameIdentity=(a,b)=>regular(a) && regular(b) && a[0]===b[0] && a[1]===b[1];

function prerequisites(steps,id){
  const pending=[...(steps[id]?.depends??[])], seen=new Set();
  while(pending.length){
    const next=pending.pop();
    if(seen.has(next))continue;
    seen.add(next);
    pending.push(...steps[next].depends);
  }
  return seen;
}

async function acceptedTree(directory,campaign,id,result,path){
  const receipt=await read(result.receipt), scope=receipt.receiptScope;
  if(receipt.status!=='PASS' || receipt.stableInputs!==true || receipt.task!==result.task ||
     receipt.source!==result.source || digest(JSON.stringify(receipt))!==result.receiptHash ||
     scope?.kind!=='CHANGED_SCOPE' || scope.mission!==campaign.id || scope.task!==result.task ||
     scope.baselineHash!==receipt.baselineHash || !scope.changedPaths.includes(path) || !receipt.paths.includes(path))
    throw new Error('Invalid accepted pytest prerequisite receipt: '+id);
  const tree=await read(join(directory,`checkpoint-${id}.json`));
  if(digest(JSON.stringify(tree))!==result.source)throw new Error('Invalid accepted pytest prerequisite checkpoint: '+id);
  return tree;
}

async function prerequisiteInputs({task,current,step},paths,args,frozen){
  const staged=new Set(paths);
  const external=[...(explicitPytestFiles(args)??[])].filter(p=>!staged.has(p) && !current.files[p]?.[0]);
  if(!external.length || !step)return [];
  const directory=task.refactor?.directory??task.refactorFinal;
  if(!directory)throw new Error('Missing campaign for external pytest inputs');
  const campaign=await read(state(directory));
  if(campaign.root!==task.root || campaign.id!==(task.refactor?.campaign??task.missionId))
    throw new Error('Campaign changed before freezing external pytest inputs');
  const owners=task.refactor ? [task.refactor.id] : step.milestones;
  const dependencies=owners.map(id=>prerequisites(campaign.steps,id));
  const accepted=Object.entries(campaign.results).reverse()
    .filter(([id])=>dependencies.length && dependencies.every(ids=>ids.has(id)));
  for(const path of external){
    const source=accepted.find(([,result])=>result.paths.includes(path));
    if(!source)throw new Error('No accepted prerequisite for explicit pytest test: '+path);
    const [id,result]=source;
    const tree=await acceptedTree(directory,campaign,id,result,path);
    const pin=identityAt(tree,path);
    if(!sameIdentity(pin,identityAt(current,path)) || frozen && !sameIdentity(pin,identityAt(frozen.tree,path)))
      throw new Error('Explicit pytest test differs from its accepted prerequisite: '+path);
  }
  return external;
}

async function inputs(frozen,{current,newTests,production},work,paths){
  const before=new Map(), after=new Map();
  const allowed=new Set(Array.isArray(newTests)?newTests:[]);
  for(const path of production)allowed.delete(path);
  const testPath=path=>/(?:^|\/)tests?\//.test(path) || /(?:^|\/)[^/]*test[^/]*\.py$/.test(path);
  for(const path of paths){
    const old=frozen.tree.files[path]?.[1], next=current.files[path]?.[1];
    if(!scopeList([path]) || path==='.' || !regular(next))
      throw new Error('Regression proof requires a regular candidate file: '+path);
    // A production file this milestone creates has no checkpoint bytes: its
    // honest baseline state is absence. Test modules still need an explicit
    // newTests declaration so a test cannot be smuggled in as production.
    const createdProduction=production.includes(path) && !testPath(path);
    if(!Object.hasOwn(frozen.tree.files,path) && (allowed.has(path) || createdProduction)){
      before.set(path,null);
    }else{
      if(!regular(old) || old[0]!==next[0] || !frozen.blobs.has(old[1]))
        throw new Error('Regression proof requires frozen regular files with unchanged mode: '+path);
      before.set(path,frozen.blobs.get(old[1]));
    }
    after.set(path,await readFile(join(work,path)));
  }
  return {before,after};
}

// The ordinary candidate and all differential variants share the same offline,
// hash-checked view; the latter alone need checkpoint bytes and substitutions.
async function withWorkspace({task,current,python,options,codegenPython,serialNode},paths,action){
  const cache=resolve(process.env.XDG_CACHE_HOME || join(homedir(),'.cache'),'deadlion','scratch'), rel=relative(task.root,cache);
  if(!rel.startsWith('..'+sep) && rel!=='..')throw new Error('Capsule scratch must be outside the working checkout');
  return withScratch(async scratch=>{
    const work=join(scratch.directory,'project'), spec=join(scratch.directory,'snapshot.json');
    await mkdir(work,{mode:0o700});
    await writeFile(spec,JSON.stringify([current.files,paths]),{mode:0o600});
    const copied=await execute(['python3','-I',copier,task.root,spec,work],{...options(),scratch});
    if(copied.code!==0)throw new Error('Cannot freeze regression workspace: '+copied.stderr.slice(-1000));
    const images=await testImages(work);
    const executePytest=args=>withTestServices(images,work,options,services=>
      runPytestCapsule({root:work,python,args,options:{...options(),scratch},services,codegenPython,serialNode}));
    return action(work,executePytest);
  },cache);
}

export async function runCandidatePytest(spec,paths,args){
  const external=await prerequisiteInputs(spec,paths,args);
  return withWorkspace(spec,[...paths,...external],async(work,run)=>{
    for(const [path,bytes] of spec.restore??[])await writeFile(join(work,path),bytes);
    return run(args);
  });
}

// A plan-only rebase moves the baseline without changing any tested bytes. The
// old checkpoint bundle still holds the production/test blobs; only the plan
// differs, so its identities can be paired with the new campaign tree.
async function checkpointBytes(spec,directory,checkpoint){
  try{return await loadCheckpointBytes(directory,checkpoint);}catch(error){
    if(!/Checkpoint bytes unavailable/.test(error.message)||!spec.task?.refactor)throw error;
    const campaign=await read(join(spec.task.refactor.directory,'plan-state.json')).catch(()=>null);
    const tree=campaign?.checkpointPath?await read(join(spec.task.refactor.directory,campaign.checkpointPath)).catch(()=>null):null;
    const bundle=await readBundle(join(directory,'checkpoint-bytes')).catch(()=>null);
    if(!campaign||!tree||!bundle)throw error;
    if(changes(bundle.manifest.tree,tree).some(path=>path!==campaign.path))throw error;
    return {tree,entries:bundle.manifest.entries,blobs:bundle.blobs};
  }
}

export async function withPytestTrials(spec,prove){
  const {current,directory,checkpoint,tests,production}=spec;
  const frozen=await checkpointBytes(spec,directory,checkpoint);
  for(const [path,pin] of Object.entries(spec.witnessTestPins??{}))
    if(tests.includes(path) && pin !== null &&
        JSON.stringify(frozen.tree.files[path]?.[1])!==JSON.stringify(pin))
      throw new Error('Interface test checkpoint differs from its reviewed bytes: '+path);
  const paths=[...tests,...production];
  const external=await prerequisiteInputs(spec,paths,spec.step?.argv.slice(3)??[],frozen);
  return withWorkspace(spec,[...paths,...external],async(work,executePytest)=>{
    const {before,after}=await inputs(frozen,spec,work,paths);
    const oldPaths=new Set();
    const run=async(variant,args)=>{
      if(!['candidate','baseline','original-tests'].includes(variant))throw new Error('Unknown pytest trial');
      const restore=new Set(variant==='baseline'?production:variant==='original-tests'?tests:[]);
      for(const p of paths)if(restore.has(p)!==oldPaths.has(p)){
        const file=join(work,p), bytes=(restore.has(p)?before:after).get(p);
        if(bytes===null)await unlink(file);
        else if(before.get(p)===null){
          const mode=current.files[p][1][0]&0o111?0o700:0o600;
          await writeFile(file,bytes,{flag:'wx',mode});
        }else await writeFile(file,bytes);
        if(restore.has(p))oldPaths.add(p);else oldPaths.delete(p);
      }
      return executePytest(args);
    };
    return await prove({before,after,run});
  });
}

export async function runFinalPytest(spec,paths,args){
  // Authenticate the historical frozen inputs, without replaying red on a
  // different production tree.
  if(spec.prior){
    const frozen=await loadCheckpointBytes(spec.directory,spec.checkpoint);
    for(const path of [...spec.prior.production,...Object.keys(spec.prior.files)]){
      const old=frozen.tree.files[path]?.[1];
      if(Object.hasOwn(frozen.tree.files,path) && (!regular(old) || !frozen.blobs.has(old[1])))
        throw new Error('Checkpoint bytes unavailable for historical pytest proof: '+path);
    }
  }
  const staged=new Set(paths);
  for(const path of explicitPytestFiles(args)??[]){
    if(!regular(identityAt(spec.current,path)))throw new Error('Final pytest target is missing: '+path);
    if(!spec.current.files[path][0] && !staged.has(path))throw new Error('Final pytest target has no accepted input: '+path);
  }
  return withWorkspace(spec,[...staged],async(work,run)=>{
    for(const [path,bytes] of spec.restore??[])await writeFile(join(work,path),bytes);
    return run(args);
  });
}
