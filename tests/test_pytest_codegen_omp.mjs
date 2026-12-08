import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdir,mkdtemp,symlink,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import test from 'node:test';
import {codegenPairs} from '../plugins/deadlion/omp/pytest-codegen-group.mjs';
import {codegenMounts} from '../plugins/deadlion/omp/pytest-codegen-tools.mjs';
import {pythonRuntime} from '../plugins/deadlion/omp/pytest-runtime.mjs';

const pin = {path:'/external/bin/python',real:'/runtime/bin/python3.12',identity:['1','2','3','4']};
const scope = ['scripts/codegen.sh','tests/test_example.py'];
const suite = {type:'functional',name:'suite',milestones:['P'],scope,argv:[pin.path,'-m','pytest','tests/test_example.py']};
const gate = {type:'artifact',name:'artifact',milestones:['P'],scope,argv:['bash','scripts/gate.sh','contracts']};
const revision = {root:'/project',catalog:[suite,gate],pins:[{executable:pin},{}]};
function group(projected=false) {
  return [suite,gate].map(row=>({...row,campaignCatalog:true,...(projected && {name:'projected '+row.name,
    scope:['tests/test_example.py'],milestones:['C'],...(row===gate && {projectedScript:'P',contractRuntime:{python:pin}})})}));
}

test('only the validated whole contracts pair lends its pinned interpreter to its own suite',()=>{
  for (const projected of [false,true]) {
    const checks = group(projected);
    const outsider = {...checks[0],milestones:['unrelated']};
    assert.deepEqual(codegenPairs([...checks,outsider],revision),[[checks[0],pin,checks[1]]]);
  }
  for (const change of [g=>g.pop(),g=>g[0].argv=[...suite.argv,'-k','less'],g=>g[0].scope=['scripts'],
    g=>g[1].projectedScript='unknown',g=>g[1].contractRuntime={python:{...pin,path:'/other/bin/python'}},
    g=>g[1].argv=['bash','scripts/gate.sh','all'],g=>g[0].type='invariant']) {
    const checks = group(true);
    change(checks);
    assert.deepEqual(codegenPairs(checks,revision),[]);
  }
});

const body = `# -*- coding: utf-8 -*-
import sys
from datamodel_code_generator.__main__ import main
if __name__ == "__main__":
    if sys.argv[0].endswith("-script.pyw"):
        sys.argv[0] = sys.argv[0][:-11]
    elif sys.argv[0].endswith(".exe"):
        sys.argv[0] = sys.argv[0][:-4]
    sys.exit(main())
`;
const record = (name,bytes) => `../../../bin/${name},sha256=${createHash('sha256').update(bytes).digest('base64url')},${bytes.length}\n`;

test('a matching mutable installation RECORD cannot authorize substituted tools',async t=>{
  const prefix = await mkdtemp(join(tmpdir(),'dl-cli-test-'));
  t.after(()=>rm(prefix,{recursive:true,force:true}));
  const bin=join(prefix,'bin'),site=join(prefix,'site-packages'),scratch=join(prefix,'private');
  const python=join(bin,'python'),generator='datamodel-codegen';
  const generatorRecord=join(site,'datamodel_code_generator-0.56.0.dist-info','RECORD');
  const ruffRecord=join(site,'ruff-0.16.2.dist-info','RECORD');
  for(const dir of [bin,scratch,dirname(generatorRecord),dirname(ruffRecord)])await mkdir(dir,{recursive:true});
  const mount=()=>codegenMounts(python,site,'/venv/site',scratch);
  const fakeRuff='#!/bin/sh\nexit 0\n';
  await writeFile(join(bin,'ruff'),fakeRuff,{mode:0o700});
  await writeFile(ruffRecord,record('ruff',fakeRuff));
  for (const [shebang,entry,error] of [[python,body,/Unapproved Ruff/],['/usr/bin/python',body,/entry point or interpreter/],
    [python,'import replacement\n',/entry point or interpreter/]]) {
    const launcher=`#!${shebang}\n${entry}`;
    await writeFile(join(bin,generator),launcher,{mode:0o700});
    await writeFile(generatorRecord,record(generator,launcher));
    await assert.rejects(mount,error);
  }
  await rm(join(bin,generator));
  await symlink('/usr/bin/true',join(bin,generator));
  await assert.rejects(mount,/symlink/);
});

test('a copies venv prefix is mounted read-only and its bin is on PATH',async t=>{
  const base=await mkdtemp(join(tmpdir(),'dl-runtime-prefix-'));t.after(()=>rm(base,{recursive:true,force:true}));
  const prefix=join(base,'venv'),scratch=join(base,'scratch');await mkdir(scratch);
  execFileSync('python3',['-m','venv','--copies',prefix]);
  const runtime=await pythonRuntime(join(prefix,'bin','python'),scratch);
  const bind=runtime.prefixMounts.indexOf(prefix);
  assert.ok(bind>0);assert.equal(runtime.prefixMounts[bind-1],'--ro-bind');
  assert.ok(runtime.env.PATH.startsWith(join(prefix,'bin')));
});
