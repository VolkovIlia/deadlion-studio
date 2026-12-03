import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtemp,mkdir,writeFile,readFile,readdir,rm,stat,chmod} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {testImages,withTestServices} from '../plugins/deadlion/omp/pytest-services.mjs';
const copier=fileURLToPath(new URL('../plugins/deadlion/omp/pytest_workspace.py',import.meta.url));
async function fixture(t){const dir=await mkdtemp(join(tmpdir(),'capsule-inputs-'));t.after(()=>rm(dir,{recursive:true,force:true}));return dir;}

test('staging checks bytes, excludes credentials and does not copy unrelated untracked files',async t=>{
  const dir=await fixture(t),root=join(dir,'root'),work=join(dir,'work'),spec=join(dir,'snapshot.json');
  await mkdir(root);await mkdir(work);const entries={};
  for(const name of ['module.py','.env.test','operator.pem','untracked.txt','new.py']){
    await writeFile(join(root,name),name);await chmod(join(root,name),0o600);
    entries[name]=[name==='untracked.txt'||name==='new.py'?null:['tracked'],[(await stat(join(root,name))).mode,createHash('sha256').update(name).digest('hex')]];
  }
  await writeFile(spec,JSON.stringify([entries,['new.py']]));
  const freeze=()=>execFileSync('python3',['-I',copier,root,spec,work],{stdio:'pipe'});
  freeze();assert.deepEqual((await readdir(work)).sort(),['module.py','new.py']);assert.equal(await readFile(join(work,'new.py'),'utf8'),'new.py');
  await rm(work,{recursive:true});await mkdir(work);await writeFile(join(root,'module.py'),'changed');
  assert.throws(freeze,/differs from verified bytes/);
});

test('service discovery consumes only pinned official image identities, not compose commands or volumes',async t=>{
  const root=await fixture(t),file=join(root,'compose.test.yml'),sha='a'.repeat(64);
  assert.deepEqual(await testImages(root),{});
  await writeFile(file,`services:\n  db:\n    image: docker.io/pgvector/pgvector:pg17@sha256:${sha}\n    command: ignored\n    volumes: [/host]\n`);
  assert.deepEqual(await testImages(root),{postgres:'docker.io/pgvector/pgvector@sha256:'+sha});
  for(const ref of ['docker.io/library/redis:latest','elsewhere.invalid/library/postgres@sha256:'+sha]){
    await writeFile(file,`services:\n  db:\n    image: ${ref}\n`);await assert.rejects(testImages(root),/pinned by digest/);
  }
  assert.equal(await withTestServices({},root,()=>({timeout:1}),s=>s??'no services'),'no services');
});
