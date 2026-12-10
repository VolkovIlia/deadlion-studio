import {constants} from 'node:fs';
import {lstat,open,readdir,realpath,stat} from 'node:fs/promises';
import {dirname,isAbsolute,join} from 'node:path';
import {digest} from './evidence.mjs';
import {withScratch} from './scratch.mjs';
import {contractsInvocation} from './contracts-boundary-overlay.mjs';

export const scriptFingerprint=identities=>digest(JSON.stringify(identities));

export async function checkExecutable(pin){
  const s=await stat(pin.path,{bigint:true});
  if(!s.isFile() || await realpath(pin.path)!==pin.real ||
      JSON.stringify([s.dev,s.ino,s.size,s.ctimeNs].map(String))!==JSON.stringify(pin.identity))
    throw new Error('Approved executable changed: '+pin.path);
}

// gate-lib may prepend either checkout venv to PATH. Never follow one into
// candidate code: only the very same external prefix as the granted interpreter.
export async function contractsRuntime(root,python,shell){
  await checkExecutable(python);await checkExecutable(shell);
  const prefix=dirname(dirname(python.path));
  if(!isAbsolute(python.path) || python.real.startsWith(root+'/') || prefix===root || prefix.startsWith(root+'/') || await realpath(prefix)!==prefix ||
      shell.real!==await realpath('/usr/bin/bash'))throw new Error('Expected the original external Python prefix and system bash');
  for(const name of ['venv','.venv']){
    const path=join(root,name);
    try {await lstat(path);} catch(error){if(error.code==='ENOENT')continue;throw error;}
    if(await realpath(path)!==prefix || await realpath(join(path,'bin/python'))!==python.real)
      throw new Error('Unapproved checkout interpreter: '+path);
  }
}

async function verifierFiles(root,path,allowed){
  for(const item of await readdir(join(root,path),{withFileTypes:true})){
    const name=join(path,item.name);
    if(item.isDirectory()){
      if(item.name==='__pycache__'){
        const entries=await readdir(join(root,name),{withFileTypes:true});
        if(entries.every(e=>e.isFile() && /^[\w.-]+\.pyc$/.test(e.name)))continue;
      }
      await verifierFiles(root,name,allowed);
    }else if(!item.isFile() || !allowed.has(name))throw new Error('Unpinned verifier input: '+name);
  }
}

export async function checkScriptInventory(root,paths){
  if(await realpath(join(root,'scripts'))!==join(root,'scripts'))throw new Error('Verifier scripts/ directory changed');
  await verifierFiles(root,'scripts',new Set(paths)); // includes ignored files absent from Git snapshots
}

async function currentIdentity(root,path){
  const file=join(root,path);
  if(await realpath(file)!==file)throw new Error('Verifier path changed: '+path);
  const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const stat=await handle.stat();
    if(!stat.isFile())throw new Error('Not a regular verifier file: '+path);
    return [stat.mode,digest(await handle.readFile())];
  } finally {await handle.close();}
}

export async function runProjectedContracts(step,cwd,run){
  const {python,shell,files}=step.contractRuntime;
  await contractsRuntime(cwd,python,shell);
  await checkScriptInventory(cwd,step.catalogInputs);
  const identities=[];
  for(const p of step.catalogInputs)identities.push(await currentIdentity(cwd,p));
  if(scriptFingerprint(identities)!==files)throw new Error('Verifier scripts/ changed before execution');
  return runContainedContracts(step,cwd,run);
}

export async function runContainedContracts(step,cwd,run){
  const runtime=step.contractRuntime??step.contractsCapsule;
  if(runtime?.python && !step.contractRuntime)await contractsRuntime(cwd,runtime.python,runtime.shell);
  else if(runtime?.shell && !step.contractRuntime){
    await checkExecutable(runtime.shell);
    if(runtime.shell.real!==await realpath('/usr/bin/bash'))throw new Error('Expected the approved system bash');
  }
  // No caller hooks, cached project bytecode, shell functions, Git filters
  // from the user's home, inherited PYTHONPATH, or relative executable lookup.
  return withScratch(async({directory})=>run('plan: '+step.name,await contractsInvocation(step,cwd,directory),false,{
    PATH:(runtime?.python ? dirname(runtime.python.path)+':' : '')+'/usr/bin:/bin',
    HOME:directory,TMPDIR:directory,LC_ALL:'C.UTF-8',GIT_CONFIG_NOSYSTEM:'1',
    PYTHONNOUSERSITE:'1',PYTHONSAFEPATH:'1',PYTHONPYCACHEPREFIX:join(directory,'pycache'),
    GATE_REPORT_DIR:join(directory,'reports'),RUFF_CACHE_DIR:join(directory,'ruff-cache'),
  },cwd));
}
