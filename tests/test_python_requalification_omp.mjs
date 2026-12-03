import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {copyFile,mkdir,mkdtemp,readFile,realpath,rm,stat,symlink,writeFile} from 'node:fs/promises';
import {packageInstallation,testPackages} from './python-probe-fixture.mjs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import test from 'node:test';
import {qualifyCampaignPython} from '../plugins/deadlion/omp/python-requalification.mjs';

const python='/usr/bin/python3';
const hash=s=>createHash('sha256').update(s).digest('hex');
async function identity(path){
  const s=await stat(path,{bigint:true});
  return [s.dev,s.ino,s.size,s.ctimeNs].map(Number);
}
async function fixture(t){
  const base=await mkdtemp(join(tmpdir(),'deadlion-python-proof-'));
  t.after(()=>rm(base,{recursive:true,force:true}));
  const root=join(base,'checkout'),directory=join(base,'task');
  const previous=join(base,'.cache/uv/builds-v0/.tmp8JpE3E/bin/python3');
  const runner=join(base,'taska-audit.Sfs5kJaD/venv/bin/python');
  for(const dir of [root,directory,dirname(previous),dirname(runner)])await mkdir(dir,{recursive:true});
  await symlink(python,previous); // Different venv launch path, same OS inode.
  await copyFile('/usr/bin/true',runner);
  const oracle=join(root,'test_stock.py');
  await writeFile(oracle,'def test_stock(): assert 1\n');
  const check={campaignCatalog:true,type:'functional',argv:[runner,'-m','pytest',oracle],catalogInputs:['test_stock.py']};
  const grant=hash('grant'), baseline=join(directory,'structural-baseline.json');
  await writeFile(baseline,JSON.stringify({lizard:true})); // T28 predates lizardVersion.
  const tools={core:hash('core'),integration:hash('old plugin'),omp:'old runtime',configs:[],
    protected:[oracle,runner],protectedArtifacts:[oracle],inputs:{[oracle]:hash(await readFile(oracle)),[runner]:await identity(runner)},
    approvedCommands:[{command:runner,cwd:root,path:runner}],tools:{ruff:{status:'unavailable',path:null,project:{}},
      python3:{status:'installed',path:previous,identity:await identity(previous),project:{}}}};
  await rm(previous); // A sealed old identity survives the temporary uv executable.
  const observed=structuredClone(tools);
  Object.assign(observed,{integration:hash('new plugin'),omp:'new runtime'});
  Object.assign(observed.tools.python3,{path:python,identity:await identity(python)});
  const task={root,directory,tools,autonomous:true,refactor:{campaign:'campaign',id:'T28',step:{id:'T28'}},
    policy:{campaignGrant:grant,checks:[check]},catalogRevision:grant,catalogSelection:hash(JSON.stringify([check]))};
  return {task,observed,baseline,previous,oracle,runner,base};
}

test('T28: measure isolated JS under the observed system Python; match a recorded Lizard version when present',async t=>{
  const {task,observed,baseline,previous,base}=await fixture(t);
  const [version,dirs]=testPackages();
  packageInstallation(t,dirs);
  const marker=join(base,'checkout-imported');
  await writeFile(join(task.root,'lizard.py'),`open(${JSON.stringify(marker)},'w').close()\nraise AssertionError()\n`);
  const cwd=process.cwd(),env=process.env.PYTHONPATH;
  let proof;
  try{
    process.chdir(task.root);
    process.env.PYTHONPATH=task.root;
    proof=await qualifyCampaignPython(task,observed);
  }finally{
    process.chdir(cwd);
    if(env===undefined)delete process.env.PYTHONPATH;else process.env.PYTHONPATH=env;
  }
  assert.ok(proof,'an unversioned historical baseline still requires a measured replacement');
  assert.equal(proof.previousPath,previous);
  assert.equal(proof.path,python);
  assert.equal(proof.realPath,await realpath(python));
  assert.match(proof.pythonVersion,/^3\.\d+\.\d+$/);
  assert.equal(proof.lizardVersion,version);
  assert.equal(proof.sample.ccn,2);
  assert.equal(proof.baselineLizardVersion,null);
  await assert.rejects(stat(marker),{code:'ENOENT'});
  await writeFile(baseline,JSON.stringify({lizard:true,lizardVersion:version}));
  assert.equal((await qualifyCampaignPython(task,observed)).baselineLizardVersion,version);
  await writeFile(baseline,JSON.stringify({lizard:true,lizardVersion:version+'-different'}));
  assert.equal(await qualifyCampaignPython(task,observed),null);
});

test('only ambient Python may drift and only for a bound autonomous milestone',async t=>{
  const f=await fixture(t);
  const cases={manual:t=>t.autonomous=false,standalone:t=>delete t.refactor,grant:t=>t.policy.campaignGrant='other',
    selection:t=>t.catalogSelection=hash('different'),core:(_,v)=>v.core=hash('other'),
    oracle:(_,v)=>v.inputs[f.oracle]=hash('changed'),runner:(_,v)=>v.inputs[f.runner][2]++,
    command:(_,v)=>v.approvedCommands[0].path=python,protected:(_,v)=>v.protected.pop(),
    artifact:(_,v)=>v.protectedArtifacts.pop(),analyzer:(_,v)=>v.tools.ruff.status='installed',
    project:(_,v)=>v.tools.python3.project[f.runner]=v.inputs[f.runner],
    foreign:(_,v)=>v.tools.python3.path=f.runner,ctime:(_,v)=>v.tools.python3.identity[3]-=65536,
    missing:t=>delete t.tools.tools.python3.identity,unavailable:t=>t.tools.tools.python3.status='unavailable',
    unknown:t=>t.tools.tools.python3.identity=[0,0,0,0],same:(t,v)=>t.tools.tools.python3=v.tools.python3};
  const [,dirs]=testPackages();packageInstallation(t,dirs);
  for(const [label,mutate] of Object.entries(cases)){
    const {task,observed}=structuredClone(f);
    mutate(task,observed);
    assert.equal(await qualifyCampaignPython(task,observed),null,label);
  }
});

test('a command or protected input cannot alias either recorded interpreter',async t=>{
  const f=await fixture(t);
  const [,dirs]=testPackages();packageInstallation(t,dirs);
  const alias=join(f.base,'python-link');await symlink(python,alias);
  for(const kind of ['python3 command','previous path','target identity','unhashed alias','hashed alias','missing mapping']){
    const {task,observed}=structuredClone(f);
    if(kind==='target identity')task.tools.tools.python3.identity=task.tools.inputs[f.runner];
    for(const inv of [task.tools,observed]){
      if(kind==='python3 command')inv.approvedCommands[0].command='python3';
      if(kind==='previous path')inv.protected.push(f.previous);
      if(kind.endsWith('hashed alias')){
        inv.inputs[alias]=kind==='hashed alias'?hash(await readFile(alias)):await identity(alias);
        inv.protectedArtifacts.push(alias);inv.protected.push(alias);
      }
      if(kind==='missing mapping')inv.approvedCommands=[];
    }
    assert.equal(await qualifyCampaignPython(task,observed),null,kind);
  }
});

test('a version label without a working parser, missing installation, timeout or cancellation never qualifies',async t=>{
  const {task,observed,base}=await fixture(t);
  const packages=join(base,'packages');await mkdir(packages);
  packageInstallation(t,[packages]);
  assert.equal(await qualifyCampaignPython(task,observed),null);
  await writeFile(join(packages,'lizard.py'),`from types import SimpleNamespace\nversion='1.2.3'\nget_reader_for=lambda _: True\n`+
    `row=SimpleNamespace(name='deadlionProbe',nloc=4,cyclomatic_complexity=1)\n`+
    `analyze_file=SimpleNamespace(analyze_source_code=lambda *_: SimpleNamespace(function_list=[row]))\n`);
  assert.equal(await qualifyCampaignPython(task,observed),null);
  assert.equal(await qualifyCampaignPython(task,observed,{timeout:1}),null);
  const controller=new AbortController();controller.abort();
  await assert.rejects(qualifyCampaignPython(task,observed,{signal:controller.signal}));
});

test('a pinned external runner replaced between inventory and qualification is refused',async t=>{
  const {task,observed,runner}=await fixture(t);
  await rm(runner);
  await symlink(python,runner);
  const [,dirs]=testPackages();packageInstallation(t,dirs);
  assert.equal(await qualifyCampaignPython(task,observed),null);
});
