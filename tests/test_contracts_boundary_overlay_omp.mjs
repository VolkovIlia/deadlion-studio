import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,realpath,rm,stat,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import test from 'node:test';
import {saveCheckpointBytes} from '../plugins/deadlion/omp/candidate-bundle.mjs';
import {checkerPath} from '../plugins/deadlion/omp/boundary-grant.mjs';
import {contractsInvocation} from '../plugins/deadlion/omp/contracts-boundary-overlay.mjs';
import {digest,stateHome} from '../plugins/deadlion/omp/evidence.mjs';
import {execute} from '../plugins/deadlion/omp/process.mjs';

test('contracts regeneration writes only to the private generated directory',async t=>{
  const root=await mkdtemp(join(tmpdir(),'dl-contracts-')),cwd=join(root,'project'),scratch=join(root,'scratch');
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(join(cwd,'scripts'),{recursive:true});
  await mkdir(join(cwd,'src/generated'),{recursive:true});
  await mkdir(scratch);
  await writeFile(join(cwd,'src/generated/model.py'),'original');
  await writeFile(join(cwd,'scripts/gate.sh'),`set -eu
printf regenerated > src/generated/model.py
if touch outside-generated; then exit 1; fi
`);
  const step={argv:['bash','scripts/gate.sh','contracts']};
  const result=await execute(await contractsInvocation(step,cwd,scratch),{cwd,env:{PATH:'/usr/bin:/bin'},timeout:5000});
  assert.equal(result.code,0,result.stderr);
  assert.equal(await readFile(join(cwd,'src/generated/model.py'),'utf8'),'original');
  assert.equal(await readFile(join(scratch,'generated/model.py'),'utf8'),'regenerated');
});

test('original contracts replay follows the pinned venv through a runtime prefix alias without exposing its parent',async t=>{
  const home=await mkdtemp(join(tmpdir(),'dl-prefix-')),cwd=join(home,'project'),scratch=join(home,'scratch');
  const prior=process.env.XDG_STATE_HOME;process.env.XDG_STATE_HOME=join(home,'state');
  t.after(async()=>{if(prior===undefined)delete process.env.XDG_STATE_HOME;else process.env.XDG_STATE_HOME=prior;await rm(home,{recursive:true,force:true});});
  const real=await realpath('/usr/bin/python3'),prefix=join(home,'python-env'),alias=join(home,'runtime-latest');
  await mkdir(join(prefix,'bin'),{recursive:true});await mkdir(join(cwd,'scripts'),{recursive:true});await mkdir(scratch);
  await symlink(dirname(dirname(real)),alias);const python=join(prefix,'bin/python');
  await symlink(join(alias,'bin',basename(real)),python);await symlink(prefix,join(cwd,'venv'));
  await writeFile(join(prefix,'pyvenv.cfg'),`home = ${alias}/bin\ninclude-system-site-packages = false\n`);
  await writeFile(join(home,'private-input'),'must never mount this parent');
  const script=join(cwd,checkerPath),original='print("original")\n';await writeFile(script,original);
  const identity=[(await stat(script)).mode,digest(original)],tree={root:cwd,files:{[checkerPath]:[['tracked'],identity]}};
  const task=randomUUID(),dir=join(stateHome(),task),checkpoint=digest(JSON.stringify(tree));
  await mkdir(dir,{recursive:true});await saveCheckpointBytes(dir,cwd,tree,[checkerPath]);await writeFile(script,'print("candidate")\n');
  await writeFile(join(cwd,'scripts/gate.sh'),`set -eu\n[ "$1" = contracts ]\n[ ! -e '${home}/private-input' ]\nvenv/bin/python -I ${checkerPath}\n`);
  const step={argv:['bash','scripts/gate.sh','contracts'],contractRuntime:{python:{path:python,real},overlay:{task,checkpoint,original:identity}}};
  const result=await execute(await contractsInvocation(step,cwd,scratch),{cwd,env:{PATH:'/usr/bin:/bin'},timeout:5000});
  assert.equal(result.code,0,result.stderr);assert.equal(result.stdout.trim(),'original');assert.match(await readFile(script,'utf8'),/candidate/);
});
