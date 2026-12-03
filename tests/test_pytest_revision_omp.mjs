import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { provePytestRevision } from '../plugins/deadlion/omp/pytest-revision.mjs';

const exec = promisify(execFile);
const plugins = fileURLToPath(new URL('../plugins/deadlion/omp/',import.meta.url));
const file = 'test_rules.py';
const original = `import pytest
from rules import score

class TestRules:
    def test_stable(self):
        assert score(0) == 0

def test_excluded():
    assert False
`;
const addition = `    @pytest.mark.asyncio
    @pytest.mark.parametrize('n', [1, 2], ids=['one::x', 'two[2]'])
    async def test_new(self, n):
        assert score(n) == n
`;
const changed = original.replace('\ndef test_excluded',addition+'\ndef test_excluded');
const args = ['-q', '-k', 'stable or new', file];
const versions = ['original-tests','baseline','candidate'];
const bytes = text => new Map([[file, Buffer.from(text)]]);

// Exercise pytest itself; this pre-existing project hook simply runs coroutine tests
// without making pytest-asyncio a dependency of the verifier test suite.
const conftest = `import asyncio, inspect
import pytest
@pytest.hookimpl(tryfirst=True)
def pytest_pyfunc_call(pyfuncitem):
    if inspect.iscoroutinefunction(pyfuncitem.obj):
        params = {k: pyfuncitem.funcargs[k] for k in pyfuncitem._fixtureinfo.argnames}
        asyncio.run(pyfuncitem.obj(**params))
        return True
`;

async function project(t, revised = changed, baseCode = 'return 0', approved = args, hooks = conftest) {
  const root = await mkdtemp(join(tmpdir(),'dl-pytest-proof-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  async function run(variant, actual) {
    assert.ok(versions.includes(variant),variant);
    assert.deepEqual(actual, approved);
    const cwd = join(root,variant);
    await mkdir(cwd);
    const report = join(cwd,'private-report.json');
    await Promise.all([
      writeFile(join(cwd,file),variant === 'original-tests' ? original : revised),
      writeFile(join(cwd,'conftest.py'),hooks),
      writeFile(join(cwd,'rules.py'),`def score(n):\n    ${variant === 'baseline' ? baseCode : 'return n'}\n`),
    ]);
    const env = {...process.env,PYTHONPATH:plugins,PYTHONDONTWRITEBYTECODE:'1',
      PYTEST_DISABLE_PLUGIN_AUTOLOAD:'1',PYTEST_ADDOPTS:'',DL_PYTEST_REVISION_REPORT:report};
    const result = await exec('python3',['-m','pytest','-p','pytest_revision_report',...actual],{cwd,env})
      .then(r=>({...r,code:0}),e=>({code:e.code,stdout:e.stdout,stderr:e.stderr}));
    const pytestReport = await readFile(report,'utf8').then(JSON.parse,()=>null);
    return {...result,pytestReport};
  }
  return provePytestRevision({step:{argv:['python3','-m','pytest',...approved]},tests:[file],
    before:bytes(original),after:bytes(revised),run});
}

test('approved filter preserves old results and proves each async parametrized node',async t=>{
  const proof = await project(t,changed,'return n if n < 2 else 0');
  assert.equal(proof.status,'PASS',proof.reason);
  const names = ['one::x','two[2]'].map(id=>`${file}::TestRules::test_new[${id}]`);
  assert.deepEqual(proof.red.nodes,[names[1]]);
  assert.deepEqual(proof.green.nodes,names);
  assert.equal(proof.green.executed,3);
  assert.deepEqual(proof.original.nodes,[`${file}::TestRules::test_stable`]);
  assert.equal(proof.original.passed,1);
  assert.equal(proof.data.code,0);
  assert.match(proof.data.stdout,/3 passed/);
});

test('AST inventory does not approve changed behavior, shadowing or import-time code',async()=>{
  for (const edit of [
    original.replace('== 0','>= 0')+ '\ndef test_new(): assert True',
    original+'\ndef test_stable(): assert True\ndef test_stable(): assert True',
    'test_new = score\n'+original+'\ndef test_new(): assert True',
    original+'\n@pytest.fixture\ndef test_new(): return 1',
    original+'\n@pytest.mark.skipif(False, reason="marked")\ndef test_new(): assert True',
    original+'\n@pytest.mark.parametrize("x", [score(1)])\ndef test_new(x): assert x',
    original+'\ndef test_new(x=score(1)): assert x',
    original+'\npytestmark = pytest.mark.xfail\n',
  ]) {
    const result = await provePytestRevision({step:{argv:['python3','-m','pytest',...args]},tests:[file],
      before:bytes(original),after:bytes(edit),run:()=>assert.fail('invalid revision executed')});
    assert.equal(result.status,'NOT VERIFIED',JSON.stringify(result));
    assert.match(result.reason,/test definition|test definitions|test methods/);
  }
});

test('printed fail summaries and assertions in production are not a new test assertion',async t=>{
  const result = await project(t,changed,'if n: raise AssertionError("E assert False / FAILED test_rules.py::TestRules::test_new")\n    return n');
  assert.notEqual(result.status,'PASS');
  assert.match(result.reason,/assert/i);
});

test('red belongs to the assertion statement, not another raise on its line',async t=>{
  const revised = changed.replace('assert score(n) == n',
    'if score(n) != n: raise AssertionError("input unavailable"); assert n');
  const proof = await project(t,revised);
  assert.notEqual(proof.status,'PASS');
  assert.match(proof.reason,/assert/i);
});

test('a new definition cannot displace the original module docstring',async()=>{
  const old = '"""contract"""\n'+original;
  const revised = 'def test_new(): assert False\n'+old;
  const result = await provePytestRevision({step:{argv:['python3','-m','pytest',...args]},tests:[file],
    before:bytes(old),after:bytes(revised),run:()=>assert.fail('invalid revision executed')});
  assert.match(result.reason,/docstring/i);
});

test('collection or fixture setup failure is not an assertion in the new test',async t=>{
  const setup = await project(t,changed.replace('test_new(self, n)', 'test_new(self, n, missing_fixture)'));
  assert.notEqual(setup.status,'PASS');
  assert.match(setup.reason,/test_new.*complete/);
  const collection = await project(t,changed,'return 0\nraise ImportError("no module")');
  assert.notEqual(collection.status,'PASS');
  assert.match(collection.reason,/collection/);
});

test('green on baseline and partially selected parameter cases do not earn evidence',async t=>{
  const green = await project(t,changed,'return n');
  assert.notEqual(green.status,'PASS');
  const partial = await project(t,changed,'return 0',['-q','-k','stable or one',file]);
  assert.notEqual(partial.status,'PASS');
});

test('collection hooks cannot silently discard one of the new parameter cases',async t=>{
  const filter = '\ndef pytest_collection_modifyitems(items):\n    items[:] = [i for i in items if "one::x" not in i.name]\n';
  const proof = await project(t,changed,'return 0',args,conftest+filter);
  assert.notEqual(proof.status,'PASS');
  assert.match(proof.reason,/excludes added test/);
});

test('original must execute and all candidate phases must pass without skips',async t=>{
  const noOriginal = await project(t,changed,'return 0',['-q','-k','new',file]);
  assert.notEqual(noOriginal.status,'PASS');
  const revised = changed.replace('assert score(n) == n',
    'assert score(n) == n\n        pytest.skip("no final proof")');
  const skipped = await project(t,revised);
  assert.notEqual(skipped.status,'PASS');
});

test('unsupported modes and missing phase evidence are never inferred from console output',async()=>{
  for (const argv of [['node','-m','pytest',file],['python3','-m','pytest','--collect-only',file],['python3','-m','pytest',file]]) {
    const proof = await provePytestRevision({step:{argv},tests:[file],before:bytes(original),after:bytes(changed),
      run:async()=>({code:0,stdout:'test_rules.py::test_new PASSED\n2 passed in 0.01s',stderr:''})});
    assert.notEqual(proof.status,'PASS');
    assert.ok(proof.reason);
  }
});
