import {mkdir,readFile,unlink,writeFile} from 'node:fs/promises';
import {join,resolve,relative,sep} from 'node:path';
import {homedir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {loadCheckpointBytes} from './candidate-bundle.mjs';
import {execute} from './process.mjs';
import {scopeList} from './coverage.mjs';
import {runPytestCapsule} from './pytest-capsule.mjs';
import {withScratch} from './scratch.mjs';
import {testImages,withTestServices} from './pytest-services.mjs';

const copier=fileURLToPath(new URL('./pytest_workspace.py',import.meta.url));
const regular=identity=>Number.isInteger(identity?.[0]) && identity[0]>=0o100000 && identity[0]<=0o100777;

async function inputs(frozen,{current,newTests,production},work,paths){
  const before=new Map(), after=new Map();
  const allowed=new Set(Array.isArray(newTests)?newTests:[]);
  for(const path of production)allowed.delete(path);
  for(const path of paths){
    const old=frozen.tree.files[path]?.[1], next=current.files[path]?.[1];
    if(!scopeList([path]) || path==='.' || !regular(next))
      throw new Error('Regression proof requires a regular candidate file: '+path);
    if(allowed.has(path) && !Object.hasOwn(frozen.tree.files,path)){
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

export function runCandidatePytest(spec,paths,args){
  return withWorkspace(spec,paths,async(work,run)=>{
    for(const [path,bytes] of spec.restore??[])await writeFile(join(work,path),bytes);
    return run(args);
  });
}

export async function withPytestTrials(spec,prove){
  const {current,directory,checkpoint,tests,production}=spec;
  const frozen=await loadCheckpointBytes(directory,checkpoint);
  for(const [path,pin] of Object.entries(spec.witnessTestPins??{}))
    if(tests.includes(path) && JSON.stringify(frozen.tree.files[path]?.[1])!==JSON.stringify(pin))
      throw new Error('Interface test checkpoint differs from its reviewed bytes: '+path);
  const paths=[...tests,...production];
  return withWorkspace(spec,paths,async(work,executePytest)=>{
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
