import {join,relative} from 'node:path';
import {digest,snapshot} from './evidence.mjs';
import {pythonBinding,importDiagnosticCandidate,bindPyrightReport} from './pyright-binding.mjs';
import {pinnedPyrightDiagnostics} from './pyright-worker.mjs';

// Only freshly observed, source-bound OMP errors enter a batch. An unavailable
// worker never downgrades the original failure or substitutes for another server.
export async function qualifyPyrightChecks(task, rows, current, source, options) {
  const groups=new Map();
  for(const {file,check} of rows){
    if(check.sourceHash!==source || !await importDiagnosticCandidate(task,file,check))continue;
    try {
      const binding=await pythonBinding(task,file);
      const launch=check.nativePyright;
      if(!binding || !launch || launch.root!==task.root || launch.server!==binding.server ||
         (launch.python && launch.python!==binding.python)){
        check.qualificationIssue='No matching pinned interpreter and native Pyright launch for this document';
        continue;
      }
      const key=JSON.stringify([binding.root,binding.cwd,binding.python,binding.server,launch.analysis]);
      if(!groups.has(key))groups.set(key,{binding,analysis:launch.analysis,rows:[]});
      groups.get(key).rows.push({file,check,binding});
    } catch(error) {check.qualificationIssue=error.message;}
  }
  for(const group of groups.values())await qualifyGroup(task,group,current,source,options);
  for(const {check} of rows)if(check.status==='FAIL' && check.qualificationIssue)
    check.reason='Native diagnostics retained. '+check.qualificationIssue;
}

async function qualifyGroup(task,{binding,analysis,rows},current,source,options){
  try {
    const files=rows.map(r=>r.file);
    const result=await pinnedPyrightDiagnostics({...binding,analysis,files,...options(),root:task.root});
    if(digest(JSON.stringify(await snapshot(task.cwd,options())))!==source)
      throw new Error('Checkout changed during pinned Pyright diagnostics');
    for(const {file,check,binding:fileBinding} of rows){
      const expected=current.files[relative(task.root,file)]?.[1]?.[1];
      if(!expected || result.files[file]?.textHash!==expected){
        check.qualificationIssue='Pyright document bytes differ from the candidate';continue;
      }
      const bound=await bindPyrightReport({...check},result,file,fileBinding);
      if(bound.pyrightQualification)Object.assign(check,bound);
    }
  }catch(error){
    if(options().signal?.aborted)throw error;
    for(const {check} of rows)check.qualificationIssue=error.message;
  }
}

// Installed dependencies are external to the Git snapshot. A receipt with a
// pinned Pyright leg is reusable only while that same leg still qualifies.
export async function revalidatePyright(task,evidence,options){
  const qualified=(evidence.checks??[]).filter(c=>c.pyrightQualification);
  if(!qualified.length)return;
  const current=await snapshot(task.cwd,options),source=digest(JSON.stringify(current));
  if(source!==evidence.source)throw new Error('Pyright receipt source changed');
  const rows=qualified.map(check=>({file:join(task.root,check.coverage.paths[0]),
    check:{...check.pyrightQualification.nativeReport,sourceHash:source}}));
  const deadline=Date.now()+ (options.timeout ?? Math.min(task.operationMs ?? 120000,45000));
  await qualifyPyrightChecks(task,rows,current,source,()=>({...options,timeout:deadline-Date.now()}));
  for(const [i,{check}] of rows.entries()){
    const prior=qualified[i].pyrightQualification, fresh=check.pyrightQualification;
    if(!fresh || check.status!==qualified[i].status || fresh.python!==prior.python || fresh.server!==prior.server ||
       fresh.version!==prior.version || JSON.stringify(fresh.file)!==JSON.stringify(prior.file))
      throw new Error('Pinned Pyright evidence changed; verify this candidate again');
  }
}
