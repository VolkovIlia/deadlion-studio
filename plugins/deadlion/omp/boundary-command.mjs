import {mkdir,readFile,readdir,realpath,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {boundaryGate,budgetPath,checkerPath,frozenBoundary} from './boundary-grant.mjs';
import {boundaryBudgetProof} from './boundary-budget.mjs';
import {checkExecutable} from './contracts-command.mjs';
import {execute} from './process.mjs';
import {pythonRuntime} from './pytest-runtime.mjs';
import {withScratch} from './scratch.mjs';
import {digest} from './evidence.mjs';

const copier=fileURLToPath(new URL('pytest_workspace.py',import.meta.url));

// The original checker scans the filesystem, not just Git's tracked set.
// An ignored source, symlink or a missing module tree cannot silently vanish
// when building the private snapshot. pycache files are not measured sources.
async function sources(root,tree,path,found){
  const full=join(root,path);
  if(await realpath(full)!==full)throw new Error('Boundary source directory changed: '+path);
  for(const e of await readdir(full,{withFileTypes:true})){
    const name=join(path,e.name);
    if(e.name==='__pycache__')continue;
    if(e.isDirectory()){await sources(root,tree,name,found);continue;}
    if(e.isSymbolicLink() || name.endsWith('.py') && (!e.isFile() || !Number.isInteger(tree.files[name]?.[1]?.[0])))
      throw new Error('Unpinned boundary source: '+name);
    if(name.endsWith('.py'))found.push(name);
  }
}

async function materialize(root,tree,step,scratch,options){
  const work=join(scratch.directory,'project'), spec=join(scratch.directory,'boundary.json'), paths=[];
  await sources(root,tree,'src/modules',paths);
  if(!paths.length)throw new Error('Strict gate requires nonempty module sources');
  const expected=Object.entries(tree.files).filter(([p,row])=>p.startsWith('src/modules/') && p.endsWith('.py') &&
    !p.split('/').includes('__pycache__') && row[1]).length;
  if(expected!==paths.length)throw new Error('Measured boundary sources changed before capture');
  paths.push(...step.catalogInputs,checkerPath,budgetPath);
  const files=Object.fromEntries(paths.map(p=>[p,tree.files[p]]));
  await mkdir(work,{mode:0o700});await writeFile(spec,JSON.stringify([files,paths]));
  const result=await execute(['/usr/bin/python3','-I',copier,root,spec,work,'--all-inputs'],{...options(),scratch});
  if(result.code!==0)throw new Error('Cannot freeze strict gate inputs: '+result.stderr.slice(-1000));
  return work;
}

function command(work,runtime,argv,timeout){
  return ['/usr/bin/bwrap','--unshare-all','--unshare-user','--disable-userns','--die-with-parent','--new-session',
    '--cap-drop','ALL','--clearenv',...runtime.mounts,'--proc','/proc','--dev','/dev','--remount-ro','/dev',
    '--size','67108864','--tmpfs','/tmp','--dir','/tmp/home','--ro-bind',work,'/work',
    '--setenv','PATH','/tools:/usr/bin:/bin','--symlink',runtime.executable,'/tools/python','--symlink',runtime.executable,'/tools/python3',
    '--setenv','LC_ALL','C.UTF-8','--setenv','LD_LIBRARY_PATH','/runtime/lib','--setenv','HOME','/tmp/home',
    '--setenv','PYTHONSAFEPATH','1','--setenv','PYTHONDONTWRITEBYTECODE','1','--setenv','GATE_REPORT_DIR','/tmp/report',
    '--remount-ro','/','--chdir','/work','--','/usr/bin/prlimit',`--cpu=${Math.ceil(timeout/1000)}`,'--as=2147483648','--nofile=256',
    '--nproc=64','--fsize=16777216','--core=0','--',...argv];
}

export async function runBoundaryGate(task,step,tree,options){
  if(!task.catalogRevision || task.policy.campaignGrant!==task.catalogRevision || !boundaryGate(step))
    throw new Error('Strict replay requires the exact bound campaign gate');
  const {python,shell}=step.boundaryRuntime, profile=step.boundary, frozen=await frozenBoundary(profile);
  await checkExecutable(python);await checkExecutable(shell);
  return withScratch(async scratch=>{
    const work=await materialize(task.root,tree,step,scratch,options), old=p=>frozen.blobs.get(frozen.tree.files[p][1][1]);
    const data=await readFile(join(work,budgetPath)), boundaryBudget=await boundaryBudgetProof(old(budgetPath),data);
    if(digest(data)!==profile.target || !boundaryBudget.changedModules.length)throw new Error('Boundary tightening not applied');
    const runtime=await pythonRuntime(python.path,scratch.directory), path=join(work,checkerPath);
    const parent=step.milestones[0]===profile.parent;
    const candidate=parent && await readFile(path);
    await writeFile(path,old(checkerPath));
    const run=()=>execute(command(work,runtime,step.argv,options().timeout),{...options(),cwd:'/',env:{PATH:'/usr/bin:/bin'},scratch});
    const original=await run();let result=original;
    if(original.code===0 && parent){await writeFile(path,candidate);result=await run();}
    return {result,boundaryBudget:{...boundaryBudget,path:budgetPath,checkpoint:profile.checkpoint,before:frozen.tree.files[budgetPath][1][1],
      after:profile.target,originalGate:original.code,...(parent && original.code===0 && {candidateGate:result.code})}};
  });
}
