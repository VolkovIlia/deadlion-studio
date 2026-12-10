import {cp,lstat,readlink,realpath,writeFile} from 'node:fs/promises';
import {basename,dirname,join,resolve} from 'node:path';
import {boundaryParents} from './catalog-prerequisites.mjs';
import {acceptedSubjectTree} from './deferred-prerequisite.mjs';
import {checkerPath,frozenBoundary,same} from './boundary-grant.mjs';

// An accepted implementation change is NOT an oracle replacement for an
// older contracts grant. Its final replay must still see its original checker.
export async function contractsOverlay(current,dir,entry,original,tree){
  if(same(original[checkerPath],tree.files[checkerPath]) || !current.results[entry.milestones[0]])return;
  const profiles=boundaryParents(current,current.checkCatalog.revision);
  for(const profile of new Set(profiles.values())){
    if(!current.results[profile.child] || !current.results[profile.parent]?.paths.includes(checkerPath))continue;
    const proved=await acceptedSubjectTree(current,dir,profile.parent);
    if(!proved || !same(proved.files[checkerPath],tree.files[checkerPath]))continue;
    const frozen=await frozenBoundary(profile);
    if(same(frozen.tree.files[checkerPath],original[checkerPath]))
      return {task:profile.task,checkpoint:profile.checkpoint,original:original[checkerPath][1]};
  }
}

async function exists(path){
  try{return await lstat(path);}catch(e){if(e.code!=='ENOENT')throw e;}
}

// uv may point venv/bin/python at an intermediate, unversioned runtime
// prefix. Recreate that alias to the already-mounted pinned installation;
// do not expose its parent directory or infer another interpreter from PATH.
async function prefixAliases(python){
  const target=dirname(dirname(python.real)), aliases=new Set(), seen=new Set();
  let path=python.path;
  while((await lstat(path)).isSymbolicLink()){
    if(seen.has(path) || seen.size>=40)throw new Error('Invalid contracts interpreter link chain');
    seen.add(path);path=resolve(dirname(path),await readlink(path));
    const prefix=dirname(dirname(path));
    if(basename(dirname(path))==='bin' && prefix!==target && await realpath(prefix)===target){
      if(await realpath(path)!==python.real)throw new Error('Contracts interpreter alias changed');
      aliases.add(prefix);
    }
  }
  if(await realpath(path)!==python.real)throw new Error('Contracts interpreter changed');
  return [...aliases].flatMap(alias=>['--symlink',target,alias]);
}

// Preserve the original approved absolute interpreter paths and the checkout
// location, not the user's home, sockets or global writable filesystem.
async function mounts(python,cwd,scratch){
  const args=[], add=(from,to=from)=>args.push('--ro-bind',from,to);
  for(const path of ['/usr','/lib','/lib64','/bin'])if(await exists(path))add(await realpath(path),path);
  for(const prefix of new Set(python ? [python.real,python.path].map(p=>dirname(dirname(p))) : [])){
    if(prefix==='/usr')continue;
    if(prefix==='/' || await realpath(prefix)!==prefix)throw new Error('Unsafe contracts interpreter prefix');
    for(const tail of ['bin','lib','pyvenv.cfg']){
      const path=join(prefix,tail);
      if(await exists(path)){if(await realpath(path)!==path)throw new Error('Unsafe contracts runtime: '+path);add(path);}
    }
  }
  if(python)args.push(...await prefixAliases(python));
  add(cwd);args.push('--bind',scratch,scratch);
  const generated=join(cwd,'src/generated');
  if(await exists(generated)){
    if(await realpath(generated)!==generated || !(await lstat(generated)).isDirectory())throw new Error('Unsafe generated output directory');
    const privateOutput=join(scratch,'generated');
    await cp(generated,privateOutput,{recursive:true,verbatimSymlinks:true});
    args.push('--bind',privateOutput,generated);
  }
  return args;
}

export async function contractsInvocation(step,cwd,scratch){
  const {overlay,python,shell}=step.contractRuntime??step.contractsCapsule??{};
  const checker=[];
  if(overlay){
    const frozen=await frozenBoundary(overlay), original=frozen.tree.files[checkerPath][1];
    if(!same(original,overlay.original))throw new Error('Original contracts checker checkpoint changed');
    const restored=join(scratch,'original-checker.py');
    await writeFile(restored,frozen.blobs.get(original[1]),{mode:original[0]&0o777,flag:'wx'});
    checker.push('--ro-bind',restored,join(cwd,checkerPath));
  }
  return ['/usr/bin/bwrap','--unshare-all','--unshare-user','--disable-userns','--die-with-parent','--new-session','--cap-drop','ALL',
    ...await mounts(python,cwd,scratch),'--proc','/proc','--dev','/dev','--remount-ro','/dev',
    ...checker,'--remount-ro','/','--chdir',cwd,'--',shell?.real??'/usr/bin/bash',...step.argv.slice(1)];
}
