import {createHash} from 'node:crypto';
import {lstat,readFile,readlink,realpath,stat} from 'node:fs/promises';
import {basename,dirname,isAbsolute,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual as same} from 'node:util';
import {execute} from './process.mjs';

const systemPython='/usr/bin/python3';
const helper=fileURLToPath(new URL('structural.py',import.meta.url));
const sha=/^[a-f0-9]{64}$/;
const record=o=>o!==null && typeof o==='object' && !Array.isArray(o);
const absolute=p=>typeof p==='string' && isAbsolute(p) && resolve(p)===p;
const inside=(root,p)=>p===root || p.startsWith(root.endsWith('/')?root:root+'/');
const inode=(a,b)=>a[0]===b[0] && a[1]===b[1];
const identity=s=>[s.dev,s.ino,s.size,s.ctimeNs].map(Number);
// capabilities.py emits integer st_ctime_ns. JSON.parse already rounded it
// to a Number in old task records. Never round it again via milliseconds.
const pin=p=>Array.isArray(p) && p.length===4 && p.every((n,i)=>Number.isInteger(n) && (i===0?n>=0:n>0));

function delegated(task){
  const step=task.refactor;
  if(task.autonomous!==true || !step?.campaign || !step.id || step.step?.id!==step.id ||
      !sha.test(task.catalogRevision) || task.policy?.campaignGrant!==task.catalogRevision ||
      task.policy.campaignBindings!==task.catalogBindings ||
      (task.catalogBindings!==undefined && !sha.test(task.catalogBindings)))return false;
  const checks=(task.policy.checks??[]).filter(c=>c.campaignCatalog===true);
  return createHash('sha256').update(JSON.stringify(checks)).digest('hex')===task.catalogSelection;
}

function onlyPython(before,after){
  const {tools:a,omp:_oldOmp,integration:_oldPlugin,...oldPins}=before;
  const {tools:b,omp:_newOmp,integration:_newPlugin,...newPins}=after;
  if(!sha.test(before.core) || !same(oldPins,newPins))return false;
  const {python3:prior,omp:_oldRuntime,...oldTools}=a;
  const {python3:next,omp:_newRuntime,...newTools}=b;
  if(!same(oldTools,newTools) || same(prior,next))return false;
  const {identity:p,path,...oldRecord}=prior;
  const {identity:n,path:current,...newRecord}=next;
  return absolute(path) && basename(path)==='python3' && current===systemPython && pin(p) && pin(n) &&
    oldRecord.status==='installed' && record(oldRecord.project) && same(oldRecord,newRecord);
}

async function trustedBinDirectories(){
  for(const dir of ['/','/usr','/usr/bin']){
    const s=await lstat(dir);
    if(!s.isDirectory() || s.uid!==0 || (s.mode&0o022))return false;
  }
  return true;
}

async function trustedSystemPath(path,expected){
  if(!await trustedBinDirectories())return null;
  // Follow only root-controlled links in /usr/bin, not a chain which leaves
  // the OS directory and happens to end at an installed binary again.
  for(let links=0;links<8;links++){
    if(dirname(path)!=='/usr/bin' || !/^python3(?:\.\d+t?)?$/.test(basename(path)))return null;
    const s=await lstat(path,{bigint:true});
    if(s.uid!==0n)return null;
    if(!s.isSymbolicLink())return s.isFile() && !(s.mode&0o022n) && (s.mode&0o111n) && same(identity(s),expected)?path:null;
    const target=await readlink(path);
    if(target.includes('/') && !absolute(target))return null;
    path=resolve('/usr/bin',target);
  }
  return null;
}

function commandPins(task,inv){
  const {tests,profile,checks=[]}=task.policy;
  const specs=[[tests,task.root],[profile?.argv,task.root],...checks.map(c=>[c.argv,resolve(task.root,c.cwd??'.')])]
    .filter(([argv])=>argv?.length);
  return specs.length>0 && inv.approvedCommands?.length===specs.length && specs.every(([argv,cwd],i)=>{
    const row=inv.approvedCommands[i];
    return row.command===argv[0] && row.cwd===cwd && row.command!=='python3' && absolute(row.path) &&
      (!row.command.includes('/') || resolve(cwd,row.command)===row.path) && Object.hasOwn(inv.inputs,row.path);
  });
}

async function independentFile(path,value,prior,next){
  if(path===prior.path || path===next.path)return false;
  const hashed=typeof value==='string' && sha.test(value);
  if(!hashed && !pin(value))return false;
  // For a digest the inventory just measured bytes; also check the live
  // inode so a content-pinned symlink or hard link cannot hide an alias.
  const s=await stat(path,{bigint:true}), id=identity(s);
  return s.isFile() && (hashed || same(id,value)) && !inode(id,prior.identity) && !inode(id,next.identity);
}

async function independentInputs(task,inv,prior,next,signal){
  if(!record(inv.inputs) || !Array.isArray(inv.protected) || !Array.isArray(inv.protectedArtifacts) ||
      !commandPins(task,inv))return false;
  const pinned=p=>Object.hasOwn(inv.inputs,p);
  if(!inv.protected.every(pinned) || !inv.protectedArtifacts.every(pinned))return false;
  for(const [path,value] of Object.entries(inv.inputs)){
    signal?.throwIfAborted();
    if(!await independentFile(resolve(task.root,path),value,prior,next))return false;
  }
  return true;
}

const program=`import json, os, runpy, sys
from pathlib import Path
loader = runpy.run_path(sys.argv[1])['discover_lizard']
lizard = loader(Path(sys.argv[2]))
if not lizard or not lizard.get_reader_for('probe.js'):
    sys.exit(1)
source = 'function deadlionProbe(x) {\\n  if (x) return 1;\\n  return 0;\\n}\\n'
functions = lizard.analyze_file.analyze_source_code('probe.js', source).function_list
s = os.stat('/proc/self/exe')
print(json.dumps(dict(identity=[s.st_dev,s.st_ino,s.st_size,s.st_ctime_ns], path=sys.executable,
    pythonVersion='.'.join(map(str,sys.version_info[:3])), lizardVersion=lizard.version,
    functions=[[f.name,f.nloc,f.cyclomatic_complexity] for f in functions])))`;

async function measure(root,next,baseline,options){
  const result=await execute([next.path,'-I','-S','-B','-c',program,helper,root],{
    cwd:'/',env:{},signal:options.signal,timeout:Math.min(3000,options.timeout??3000),maxBytes:4096});
  if(result.code!==0)return null;
  const data=JSON.parse(result.stdout);
  if(data.path!==next.path || !same(data.identity,next.identity) || !/^3\.\d+\.\d+$/.test(data.pythonVersion) ||
      typeof data.lizardVersion!=='string' || !/^[\w.+-]{1,80}$/.test(data.lizardVersion) ||
      baseline!=null && baseline!==data.lizardVersion || !same(data.functions,[['deadlionProbe',4,2]]))return null;
  return {pythonVersion:data.pythonVersion,lizardVersion:data.lizardVersion,baselineLizardVersion:baseline??null,
    sample:{language:'JavaScript',function:'deadlionProbe',nloc:4,ccn:2}};
}

export async function qualifyCampaignPython(task,observed,options={}){
  try{
    options.signal?.throwIfAborted();
    if(!delegated(task) || !onlyPython(task.tools,observed))return null;
    const prior=task.tools.tools.python3,next=observed.tools.python3,root=await realpath(task.root);
    const realPath=await trustedSystemPath(next.path,next.identity);
    if(!realPath || inside(root,realPath) || inside(root,prior.path) || inside(root,await realpath(helper)) ||
        !await independentInputs(task,observed,prior,next,options.signal))return null;
    const baseline=JSON.parse(await readFile(join(task.directory,'structural-baseline.json'),{encoding:'utf8',signal:options.signal}));
    if(typeof baseline.lizard!=='boolean')return null;
    const proof=await measure(root,next,baseline.lizardVersion,options);
    if(!proof || await trustedSystemPath(next.path,next.identity)!==realPath)return null;
    return {previousPath:prior.path,path:next.path,realPath,...proof};
  }catch{
    return null;
  }finally{
    options.signal?.throwIfAborted();
  }
}
