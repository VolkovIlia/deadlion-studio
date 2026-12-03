import {constants} from 'node:fs';
import {access,readFile,realpath,stat} from 'node:fs/promises';
import {basename,dirname,isAbsolute,relative,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {checkEligible} from './check-schedule.mjs';
import {contains,scopeList} from './coverage.mjs';
import {digest} from './evidence.mjs';

const sha256=/^[0-9a-f]{64}$/;
const isPython=path=>/^python(?:3(?:\.\d+)?)?$/.test(basename(path));
const explicitScope=(scopes,path)=>scopeList(scopes) && scopes.some(s=>s!=='.' && contains(s,path));
function inside(root,file){
  const path=relative(root,file);
  return path!=='..' && !path.startsWith('../') && !isAbsolute(path);
}
const canonical=path=>typeof path==='string' && isAbsolute(path) && resolve(path)===path;

function sameIdentity(info,pin){
  // capabilities.py records stat integers in JSON. Legacy task.json parsed by
  // JS has already rounded nanosecond ctime; use the same conversion, not ms.
  return Array.isArray(pin) && pin.length===4 && [info.dev,info.ino,info.size,info.ctimeNs]
    .every((n,i)=>Number(n)===pin[i]);
}

async function externalExecutable(root,path,pin){
  if(!canonical(path) || inside(root,path))return false;
  const [actual,parent,info]=await Promise.all([realpath(path),realpath(dirname(path)),stat(path,{bigint:true})]);
  if(inside(root,actual) || inside(root,parent) || !info.isFile() || !sameIdentity(info,pin))return false;
  await access(path,constants.X_OK);
  return true;
}

function eligibleChecks(task,path){
  const step=task.refactor?.step;
  if(!sha256.test(task.catalogRevision) || task.policy?.campaignGrant!==task.catalogRevision ||
    !(step || task.refactorFinal) || (step && !explicitScope(step.scope,path)))return [];
  const checks=(task.policy.checks??[]).filter(c=>c.campaignCatalog===true);
  if(task.catalogSelection!==digest(JSON.stringify(checks)))return [];
  return checks.filter(c=>['functional','invariant'].includes(c.type) && checkEligible(task,c) &&
    (!step || !c.milestones || c.milestones.includes(step.id)) && explicitScope(c.scope,path) &&
    Array.isArray(c.argv) && typeof c.argv[0]==='string' && isPython(c.argv[0]) && c.argv[1]==='-m' && c.argv[2]==='pytest');
}

async function catalogInputsMatch(task,check){
  if(!Array.isArray(check.catalogInputs))return false;
  for(const name of check.catalogInputs){
    if(!scopeList([name]) || name==='.')return false;
    const path=resolve(task.root,name),pin=task.tools.inputs?.[path];
    if(!task.tools.protected?.includes(path) || await realpath(path)!==path)return false;
    const info=await stat(path,{bigint:true});
    if(!info.isFile() || !(typeof pin==='string' ? digest(await readFile(path))===pin : sameIdentity(info,pin)))return false;
  }
  return true;
}

function approvedPython(task,check,cwd){
  const command=check.argv[0];
  const rows=task.tools.approvedCommands?.filter(row=>row.command===command && row.cwd===cwd);
  const python=rows?.[0]?.path;
  if(!canonical(python) || !isPython(python) || !rows.every(row=>row.path===python) ||
    command.includes('/') && resolve(cwd,command)!==python || !task.tools.protected?.includes(python))return;
  return python;
}

async function selectInterpreter(task,file,checks){
  let selected;
  for(const check of checks){
    if(!scopeList([check.cwd??'.']))return;
    const cwd=resolve(task.root,check.cwd??'.');
    // Policy scopes are checkout-relative, while approvedCommands is keyed
    // by the actual test cwd. A sibling project's venv is never an overlay.
    if(!inside(cwd,file))continue;
    if(await realpath(cwd)!==cwd || !await catalogInputsMatch(task,check))return;
    const python=approvedPython(task,check,cwd);
    if(!python || selected && (selected.python!==python || selected.cwd!==cwd))return;
    selected??={cwd,python,pythonIdentity:task.tools.inputs?.[python]};
  }
  return selected;
}

async function regularDocument(file){
  return await realpath(file)===file && (await stat(file)).isFile();
}

export async function pythonBinding(task,path){
  if(typeof path!=='string' || !path.endsWith('.py') || !canonical(task.root))return;
  const file=resolve(task.root,path),rel=relative(task.root,file);
  if(!scopeList([rel]) || !(isAbsolute(path)?path===file:path===rel))return;
  try {
    const checks=eligibleChecks(task,rel);
    if(!checks.length || !await regularDocument(file))return;
    const selected=await selectInterpreter(task,file,checks);
    if(!selected || !await externalExecutable(task.root,selected.python,selected.pythonIdentity))return;
    const server=task.tools.tools?.['pyright-langserver'];
    if(server?.status!=='installed' || !await externalExecutable(task.root,server.path,server.identity))return;
    return {...selected,root:task.root,nativeCwd:task.cwd??task.root,file,server:server.path,serverIdentity:server.identity};
  } catch {return;} // A missing/moved pin is a refusal, never a discovery fallback.
}

const missingImport=/^  [1-9]\d*:[1-9]\d* \[error\] \[Pyright\] Import "[\w.]+" could not be resolved \(reportMissingImports\)$/;
const incomplete=row=>row?.truncated || row?.partial || row?.incomplete || row?.stale || row?.complete===false || row?.completed===false;

function completeServers(report){
  if(typeof report.server!=='string')return false;
  const servers=report.server.split(/,\s*/),required=report.requiredServers??[];
  return servers.includes('pyright') && servers.every(s=>/^[\w.-]+$/.test(s)) &&
    Array.isArray(required) && required.every(s=>servers.includes(s));
}

function onlyMissingImports(cwd,file,report){
  if(report?.source!=='omp:lsp' || report.status!=='FAIL' || !sha256.test(report.sourceHash) ||
    report.reason || report.pyrightQualification || incomplete(report) || !completeServers(report))return false;
  if(!canonical(file) || !file.endsWith('.py') || typeof report.file!=='string' || resolve(cwd,report.file)!==file)return false;
  return typeof report.output==='string' && importBlock(cwd,file,report.output);
}

function importBlock(cwd,file,output){
  const [summary,heading,...body]=output.split('\n');
  const count=/^([1-9]\d*) error\(s\):$/.exec(summary);
  if(!count)return false;
  const path=relative(cwd,file);
  if(heading!==`# ${path}`){
    if(heading!==`# ${dirname(path)}/` && heading!==`# ${dirname(file)}/`)return false;
    if(body.shift()!==`## ${basename(file)}`)return false;
  }
  return body.length===Number(count[1]) && body.every(row=>missingImport.test(row));
}

// Freshness is established by the caller around the *current native probe*,
// before attaching sourceHash. A historical task.semantic entry is not a probe.
export function importDiagnosticCandidate(task,absoluteFile,nativeReport){
  return canonical(task.root) && canonical(absoluteFile) && inside(task.root,absoluteFile) &&
    onlyMissingImports(task.cwd??task.root,absoluteFile,nativeReport);
}

function validDiagnostic(d){
  return d && typeof d.message==='string' && d.message.trim() &&
    Number.isInteger(d.severity) && d.severity>=1 && d.severity<=4 &&
    (d.rule===null || typeof d.rule==='string') && [d.line,d.column].every(n=>Number.isSafeInteger(n) && n>0);
}

function qualifiedFile(qualified,file){
  if(!/^\d+\.\d+\.\d+$/.test(qualified?.version) || incomplete(qualified))return;
  const row=qualified.files?.[file];
  if(!row || incomplete(row) || row.uri!==pathToFileURL(file).href || row.documentVersion!==1 ||
    !sha256.test(row.textHash) || !Array.isArray(row.diagnostics) || !row.diagnostics.every(validDiagnostic))return;
  const status=row.diagnostics.some(d=>d.severity===1)?'FAIL':row.diagnostics.length?'WARNING':'PASS';
  if(row.status===status)return row;
}

export async function bindPyrightReport(nativeReport,qualified,file,binding){
  if(!binding || file!==binding.file || !onlyMissingImports(binding.nativeCwd,file,nativeReport))return nativeReport;
  const row=qualifiedFile(qualified,file);
  if(!row)return nativeReport;
  const {root,cwd,python,pythonIdentity,server,serverIdentity}=binding;
  try {
    if(!await externalExecutable(root,python,pythonIdentity) || !await externalExecutable(root,server,serverIdentity) ||
      !await regularDocument(file) || digest(await readFile(file))!==row.textHash)return nativeReport;
  } catch {return nativeReport;}
  const version=qualified.version;
  const configurationWarnings=qualified.configurationWarnings??[];
  const status=row.status==='PASS' && configurationWarnings.length ? 'WARNING' : row.status;
  const output=[qualifiedOutput(version,row),...configurationWarnings].join('\n');
  return {...nativeReport,status,output,pyrightQualification:{python,server,cwd,version,nativeReport,file:row,
    environmentNotices:qualified.environmentNotices??[],configurationWarnings}};
}

const levels=['','error','warning','info','hint'];
function qualifiedOutput(version,row){
  const label=`Pyright ${version} with pinned pytest interpreter`;
  if(!row.diagnostics.length)return label+': no diagnostics';
  const findings=row.diagnostics.map(d=>`${d.line}:${d.column} [${levels[d.severity]}] ${d.message}`+(d.rule?` (${d.rule})`:''));
  return `${label}: ${row.status}\n${findings.join('\n')}`;
}
