import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,mkdtemp,rename,rm,stat,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';
import {bindPyrightReport,importDiagnosticCandidate,pythonBinding} from '../plugins/deadlion/omp/pyright-binding.mjs';

const target='src/modules/inventory/routes/stock.py';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
// Original 4.6.24 OMP gate row: two Pyright errors among three reporting servers.
const output='2 error(s):\n# src/modules/inventory/routes/\n## stock.py\n'+
  '  12:6 [error] [Pyright] Import "fastapi" could not be resolved (reportMissingImports)\n'+
  '  13:6 [error] [Pyright] Import "pydantic" could not be resolved (reportMissingImports)';
const native={source:'omp:lsp',file:target,server:'pyright, ruff, ast-grep',output,status:'FAIL',
  sourceHash:'5e2781501eba8c8a844b8fe7097f1e928fee71345e9210324828dbe1a61bdaf0',required:true,
  requiredServers:['pyright','ruff','ast-grep']};
function seal(task){task.catalogSelection=sha(JSON.stringify(task.policy.checks.filter(c=>c.campaignCatalog)));}
async function identity(path){const s=await stat(path,{bigint:true});return [s.dev,s.ino,s.size,s.ctimeNs].map(Number);}
async function fixture(t){
  const home=await mkdtemp(join(tmpdir(),'pyright-binding-')), root=join(home,'checkout');
  t.after(()=>rm(home,{recursive:true,force:true}));
  const file=join(root,target), python=join(home,'python'),server=join(home,'pyright-langserver');
  await mkdir(dirname(file),{recursive:true});await writeFile(file,'import fastapi\n');
  await Promise.all([python,server].map(p=>writeFile(p,'external',{mode:0o755})));
  const check={name:'T28 Verify 1',type:'functional',campaignCatalog:true,scope:[target],milestones:['T28'],
    cwd:'.',catalogInputs:[],argv:[python,'-m','pytest','-q','tests/test_stock.py']};
  const grant=sha('grant'), task={root,cwd:root,catalogRevision:grant,refactor:{id:'T28',step:{id:'T28',scope:[target]}},
    policy:{campaignGrant:grant,checks:[check]},tools:{protected:[python],inputs:{[python]:await identity(python)},
      approvedCommands:[{command:python,cwd:root,path:python}],
      tools:{'pyright-langserver':{status:'installed',path:server,identity:await identity(server),project:{}}}}};
  seal(task);return {root,file,python,server,task,check,home};
}
function qualified(file,diagnostics=[]){return {version:'1.1.414',files:{[file]:{uri:pathToFileURL(file).href,
  documentVersion:1,textHash:sha('import fastapi\n'),status:diagnostics.some(d=>d.severity===1)?'FAIL':diagnostics.length?'WARNING':'PASS',diagnostics}}};}
const diagnostic=severity=>({message:'Type mismatch',severity,rule:'reportAssignmentType',line:12,column:6});

test('legacy selection binds one external pytest interpreter, not the canonical binary behind a venv symlink',async t=>{
  const {task,check,file,python,server}=await fixture(t);
  await rename(python,python+'.base');await symlink(python+'.base',python);
  task.tools.inputs[python]=await identity(python);
  task.tools.approvedCommands.push({...task.tools.approvedCommands[0]});
  task.policy.checks.push({...check,name:'second pytest target'});seal(task);
  const binding=await pythonBinding(task,file);assert.equal(binding.python,python);assert.equal(binding.server,server);
});

test('other milestone, broad or mismatched checkout scope, unbound or altered policy grant cannot infer interpreter',async t=>{
  const {task,file}=await fixture(t);
  for(const mutation of [v=>v.policy.checks[0].milestones=['T29'],v=>v.policy.checks[0].scope=['.'],
    v=>v.policy.checks[0].scope=['src/modules/inventorytmp'],v=>v.refactor.step.scope=['docs'],
    v=>v.policy.checks[0].campaignCatalog=false,v=>v.policy.campaignGrant='different',
    v=>v.policy.checks[0].argv.splice(1,2,'tools/pytest.py'),v=>v.tools.protected=[],
    v=>v.tools.approvedCommands[0].cwd=dirname(v.root)]){
    const changed=structuredClone(task);mutation(changed);seal(changed);assert.equal(await pythonBinding(changed,file),undefined);
  }
  task.policy.checks[0].name='edited';assert.equal(await pythonBinding(task,file),undefined);
});

test('check cwd and scope must both cover path: nested cwd scope is still checkout-relative',async t=>{
  const {task,check,file,root}=await fixture(t);
  check.cwd='src/modules';check.scope=['src/modules/inventory'];task.tools.approvedCommands[0].cwd=join(root,check.cwd);seal(task);
  assert.equal((await pythonBinding(task,file)).cwd,join(root,check.cwd));
  check.scope=['inventory'];seal(task);assert.equal(await pythonBinding(task,file),undefined);
  await mkdir(join(root,'other'));check.scope=[target];check.cwd='other';task.tools.approvedCommands[0].cwd=join(root,'other');seal(task);
  assert.equal(await pythonBinding(task,file),undefined);
});

test('distinct candidate interpreters and conflicting command resolutions never select the first',async t=>{
  const {task,check,file,home,python}=await fixture(t),other=join(home,'second','python');
  await mkdir(dirname(other));await symlink(python,other);
  task.tools.protected.push(other);task.tools.inputs[other]=await identity(other);
  task.policy.checks.push({...check,argv:[other,...check.argv.slice(1)]});seal(task);
  task.tools.approvedCommands.push({command:other,cwd:task.root,path:other});
  assert.equal(await pythonBinding(task,file),undefined);
  task.policy.checks.pop();seal(task);task.tools.approvedCommands.at(-1).command=python;
  assert.equal(await pythonBinding(task,file),undefined);
});

for(const program of ['python','server'])test(`changed or checkout-owned ${program} cannot qualify evidence`,async t=>{
  const fixtureData=await fixture(t),{task,file,root}=fixtureData,path=fixtureData[program];
  await writeFile(path,'replacement');assert.equal(await pythonBinding(task,file),undefined);
  const local=join(root,program);await rename(path,local);await symlink(local,path);
  if(program==='python')task.tools.inputs[path]=await identity(path);else task.tools.tools['pyright-langserver'].identity=await identity(path);
  assert.equal(await pythonBinding(task,file),undefined);
});

test('only exact complete fresh native missing-import rows for this document qualify',async t=>{
  const {task,file}=await fixture(t);
  assert.equal(importDiagnosticCandidate(task,file,native),true);
  for(const patch of [{source:'external:lsp'},{sourceHash:undefined},{status:'INCONCLUSIVE'},{file:'other/stock.py'},
    {server:'ruff, ast-grep'},{server:'pyright, ruff'},{truncated:true},{pyrightQualification:{}},
    {server:['pyright']},{requiredServers:'pyright'},{completed:false},
    {output:output.replace('2 error','3 error')},{output:output.replace('## stock.py','## other.py')},
    {output:output.replace('# src/modules/inventory/routes/','# other/')},
    {output:output.replace('[Pyright]','[ruff]')},{output:output.replace('reportMissingImports','reportMissingModuleSource')},
    {output:output.replace('Import "fastapi" could not be resolved','Type mismatch')},
    {output:output+'\n  14:2 [warning] [ruff] unrelated'},{output:output+'\n... 1 more'},{output:output+'\nSome servers failed'}]){
    assert.equal(importDiagnosticCandidate(task,file,{...native,...patch}),false,JSON.stringify(patch));
  }
});

test('qualified receipt preserves native text, server obligations, positions and warning severity',async t=>{
  const {task,file,python,server}=await fixture(t),binding=await pythonBinding(task,file);
  for(const [diagnostics,status] of [[[],'PASS'],[[diagnostic(1)],'FAIL'],[[diagnostic(2)],'WARNING'],[[diagnostic(4)],'WARNING']]){
    const evidence=qualified(file,diagnostics),result=await bindPyrightReport(native,evidence,file,binding);
    assert.equal(result.status,status);assert.deepEqual(result.requiredServers,native.requiredServers);
    assert.doesNotMatch(result.output,/Import "fastapi"/);
    if(!diagnostics.length)assert.match(result.output,/no diagnostics/i);
    else assert.match(result.output,/12:6 \[(error|warning|hint)\].*Type mismatch/);
    const proof=result.pyrightQualification;
    assert.equal(proof.python,python);assert.equal(proof.server,server);assert.equal(proof.version,evidence.version);
    assert.deepEqual(proof.nativeReport,native);assert.deepEqual(proof.file,evidence.files[file]);
  }
});

test('unrelated error, partial proof, conflicting status or changed executable retains original failure',async t=>{
  const {task,file,server}=await fixture(t),binding=await pythonBinding(task,file);
  const mixed={...native,output:output.replace('[Pyright]','[ruff]')};
  assert.deepEqual(await bindPyrightReport(mixed,qualified(file),file,binding),mixed);
  for(const mutation of [q=>delete q.files[file],q=>delete q.files[file].diagnostics,q=>q.files[file].status='INCONCLUSIVE',
    q=>q.files[file].diagnostics=[diagnostic(1)],q=>q.files[file].diagnostics=[{message:'warning',severity:'2'}],
    q=>q.files[file].uri='file:///other',q=>delete q.files[file].documentVersion,q=>delete q.files[file].textHash,
    q=>q.files[file].textHash=sha('different document'),
    q=>q.files[file].truncated=true,q=>q.partial=true,q=>delete q.version]){
    const q=qualified(file);mutation(q);assert.deepEqual(await bindPyrightReport(native,q,file,binding),native);
  }
  await writeFile(server,'changed during probe');assert.deepEqual(await bindPyrightReport(native,qualified(file),file,binding),native);
});

test('changed catalog input invalidates an otherwise eligible external runner',async t=>{
  const {task,check,file,root}=await fixture(t),input=join(root,'invariants.py');
  await writeFile(input,'approved oracle');check.catalogInputs=['invariants.py'];
  task.tools.inputs[input]=await identity(input);task.tools.protected.push(input);seal(task);
  assert.ok(await pythonBinding(task,file));
  await writeFile(input,'changed oracle');assert.equal(await pythonBinding(task,file),undefined);
});

test('a candidate symlink to an installed interpreter is not an external environment',async t=>{
  const {task,check,file,root,python}=await fixture(t),local=join(root,'venv','bin','python');
  await mkdir(dirname(local),{recursive:true});await symlink(python,local);
  check.argv[0]=local;task.tools.protected.push(local);task.tools.inputs[local]=await identity(local);
  task.tools.approvedCommands=[{command:local,cwd:root,path:local}];seal(task);
  assert.equal(await pythonBinding(task,file),undefined);
});

test('a directory named like a Python file is not a document',async t=>{
  const {task,file}=await fixture(t);await rm(file);await mkdir(file);
  assert.equal(await pythonBinding(task,file),undefined);
});
