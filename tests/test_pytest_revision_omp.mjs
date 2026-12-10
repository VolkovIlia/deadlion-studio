import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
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

async function trials(t, {before, after, approved, originalArgs, hooks = '', baseCode = 'return 0', unchanged = {}}) {
  const root = await mkdtemp(join(tmpdir(),'dl-pytest-proof-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  async function run(variant, actual) {
    assert.ok(versions.includes(variant),variant);
    assert.deepEqual(actual, variant === 'original-tests' ? originalArgs : approved);
    const cwd = join(root,variant);
    await mkdir(cwd);
    const report = join(cwd,'private-report.json');
    await Promise.all([
      ...[...(variant === 'original-tests' ? before : after)]
        .filter(([,content])=>content !== null).map(([path,content])=>writeFile(join(cwd,path),content)),
      ...Object.entries(unchanged).map(([path,content])=>writeFile(join(cwd,path),content)),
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
  return provePytestRevision({step:{argv:['python3','-m','pytest',...approved]},tests:[...after.keys()],
    before,after,run});
}

function project(t, revised = changed, baseCode = 'return 0', approved = args, hooks = conftest) {
  return trials(t,{before:bytes(original),after:bytes(revised),approved,originalArgs:approved,hooks,baseCode});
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
    original.replace('== 0','>= 0'),
    original.replace('assert score(0) == 0','assert score(0) >= 0')+'\ndef test_new(): assert True',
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

const fresh = 'test_fresh.py';
const newTest = `"""Tests added after the frozen checkpoint."""
import pytest

@pytest.mark.parametrize("n", [0, 1])
def test_new(n):
    from rules import score
    assert score(n) == n
`;
const newInputs = (source = newTest) => ({before:new Map([[fresh,null]]),
  after:new Map([[fresh,Buffer.from(source)]]),approved:['-q',fresh]});

test('new-only module proves red and green without executing an untargeted original run',async t=>{
  const result = await trials(t,newInputs());
  assert.equal(result.status,'PASS',result.reason);
  assert.deepEqual(result.original,{status:'NOT_APPLICABLE',passed:0,nodes:[],absent:[fresh]});
  assert.deepEqual(result.red.nodes,[`${fresh}::test_new[1]`]);
  assert.deepEqual(result.green.nodes,[`${fresh}::test_new[0]`,`${fresh}::test_new[1]`]);
});

test('mixed original leg keeps unchanged selectors, changed modules and all selection options',async t=>{
  const inputs = newInputs(), stable = 'test_stable.py::test_stable';
  inputs.before.set(file,Buffer.from(original));
  inputs.after.set(file,Buffer.from(changed));
  const keep = ['-o','addopts=',stable,'-k','stable or new',file,'-q'];
  const approved = [`${fresh}::test_new`,...keep];
  const result = await trials(t,{...inputs,approved,originalArgs:keep,hooks:conftest,
    unchanged:{'test_stable.py':'def test_stable(): assert 1 + 1 == 2\n'}});
  assert.equal(result.status,'PASS',result.reason);
  assert.deepEqual(result.original.nodes,[stable,`${file}::TestRules::test_stable`]);
  assert.deepEqual(result.original.absent,[fresh]);
  assert.equal(result.green.executed,6);
});

test('every absent module needs its own assertion red, not credit from a sibling',async t=>{
  const inputs = newInputs(), second = 'test_other.py';
  inputs.before.set(second,null);
  inputs.after.set(second,Buffer.from('def test_other():\n    from rules import score\n    assert score(0) == 0\n'));
  inputs.approved.push(second);
  const result = await trials(t,inputs);
  assert.equal(result.phase,'baseline',result.reason);
  assert.equal(result.status,'NOT VERIFIED');
  assert.match(result.reason,/test_other\.py/);
});

test('missing bytes, implicit selectors and module-level setup cannot stand in for checkpoint absence',async()=>{
  for (const overrides of [
    {before:new Map()}, {before:new Map([[fresh,undefined]])}, {after:new Map([[fresh,null]])},
    {approved:['-k',fresh,file]}, {after:new Map([[fresh,Buffer.from('import rules\n'+newTest)]])},
  ]) {
    const {before,after,approved} = {...newInputs(),...overrides};
    const result = await provePytestRevision({step:{argv:['python3','-m','pytest',...approved]},tests:[fresh],
      before,after,run:()=>assert.fail('unauthorized revision executed')});
    assert.equal(result.status,'NOT VERIFIED');
    assert.equal(result.phase,undefined,result.reason);
    assert.match(result.reason,/bytes|target|test definitions/);
  }
});

test('new module import, collection, and skipped candidate are not proof',async t=>{
  const imported = await trials(t,newInputs(newTest.replace('from rules import score','from missing_rule_module import score')));
  assert.equal(imported.status,'NOT VERIFIED');
  assert.match(imported.reason,/without an assertion/);
  const collection = await trials(t,{...newInputs(),hooks:'def pytest_generate_tests(metafunc): raise ValueError("invalid data")\n'});
  assert.equal(collection.status,'NOT VERIFIED');
  assert.match(collection.reason,/unsuccessful collection/);
  const skipped = await trials(t,newInputs(newTest.replace('assert score(n) == n',
    'assert score(n) == n\n    if n: pytest.skip("not a green call")')));
  assert.notEqual(skipped.status,'PASS');
  assert.equal(skipped.phase,'candidate',skipped.reason);
  assert.match(skipped.reason,/did not pass/);
});

test('an unaccounted-for missing selector fails the mixed original leg',async t=>{
  const missing = 'test_unavailable.py';
  const result = await trials(t,{...newInputs(),approved:[fresh,'-q',missing],originalArgs:['-q',missing]});
  assert.equal(result.status,'NOT VERIFIED');
  assert.equal(result.phase,'original-tests');
  assert.notEqual(result.data.code,0);
  assert.equal(result.original,undefined);
});

test('new-only evidence rejects parameter identities that change between checkpoint and candidate',async t=>{
  const hooks = `from rules import score
def pytest_make_parametrize_id(config, val, argname):
    return str(score(val))
`;
  const result = await trials(t,{...newInputs(),hooks});
  assert.equal(result.status,'NOT VERIFIED');
  assert.equal(result.phase,'candidate',result.reason);
  assert.match(result.reason,/different test nodes/);
});

test('a named top-level rewrite is accepted only with a new definition and an identical signature', async () => {
  const script = join(plugins,'pytest_revision_inventory.py');
  const run = (before,after)=>execFileSync(process.env.PYTHON ?? 'python3',[script],{input:JSON.stringify([['tests/test_x.py',
    Buffer.from(before).toString('base64'),Buffer.from(after).toString('base64')]])}).toString();
  const base = 'def test_a():\n    assert 1 == 1\n';
  assert.throws(()=>run(base,'def test_a():\n    assert 2 == 2\n'),/new test definition/);
  const found = JSON.parse(run(base,'def test_a():\n    assert 2 == 2\n\ndef test_b():\n    assert True\n'));
  assert.deepEqual(Object.keys(found.added),['tests/test_x.py::test_b']);
  assert.deepEqual(Object.keys(found.replaced),['tests/test_x.py::test_a']);
  assert.throws(()=>run(base,'def test_a(x):\n    assert x\n\ndef test_b():\n    assert True\n'),
    /add new test definitions/);
  assert.throws(()=>run(base,'@pytest.fixture\ndef test_a():\n    return 1\n\ndef test_b():\n    assert True\n'),
    /add new test definitions/);
});

test('final evidence freshly passes every historical node without a historical red rerun',async()=>{
  const {finalEvidence}=await import('../plugins/deadlion/omp/pytest-revision.mjs');
  const node='tests/test_a.py::test_old', next='tests/test_a.py::test_new';
  const row=definition=>({definition,phases:{setup:'passed',call:'passed',teardown:'passed'}});
  const result={code:0,stdout:'',stderr:'',pytestReport:{version:1,exit:0,items:{[node]:row(node),[next]:row(next)},deselected:[]}};
  const prior={added:[node],red:{nodes:[node]},green:{nodes:[node]},original:{nodes:[]}};
  const step={argv:['python3','-m','pytest','tests/test_a.py']};
  assert.equal(finalEvidence(result,step,prior).status,'PASS');
  delete result.pytestReport.items[node];
  assert.equal(finalEvidence(result,step,prior).status,'NOT VERIFIED');
});

test('final oracle permits formatting and append-only tests but not weakened assertions',async()=>{
  const {preserveFinalOracle}=await import('../plugins/deadlion/omp/pytest-revision.mjs');
  const before=Buffer.from('def test_old():\n    assert 1 == 1\n');
  await preserveFinalOracle('tests/test_a.py',before,Buffer.from('def test_old():\n    assert 1==1\n\ndef test_new():\n    assert 2 == 2\n'));
  await assert.rejects(preserveFinalOracle('tests/test_a.py',before,Buffer.from('def test_old():\n    assert True\n')));
});

test('final oracle can append a method under an unchanged class asyncio marker', async () => {
  const {preserveFinalOracle} = await import('../plugins/deadlion/omp/pytest-revision.mjs');
  const before = original.replace('class TestRules:', '@pytest.mark.asyncio\nclass TestRules:');
  const after = before.replace('\ndef test_excluded', addition + '\ndef test_excluded');
  await preserveFinalOracle(file, Buffer.from(before), Buffer.from(after));
  await assert.rejects(preserveFinalOracle(file, Buffer.from(before), Buffer.from(after.replace(
    '@pytest.mark.asyncio\nclass', '@pytest.mark.skip\nclass'))));
  const custom = before.replace('@pytest.mark.asyncio\nclass', '@custom_marker\nclass');
  await assert.rejects(preserveFinalOracle(file, Buffer.from(custom),
    Buffer.from(custom.replace('\ndef test_excluded', addition + '\ndef test_excluded'))));
});

test('a final oracle accepts only replacements proven by the corresponding differential receipt', async () => {
  const {preserveFinalOracle} = await import('../plugins/deadlion/omp/pytest-revision.mjs');
  const before = Buffer.from('def test_old():\n    assert 1 == 1\n');
  const after = Buffer.from('def test_old():\n    assert 2 == 2\n\ndef test_new():\n    assert 3 == 3\n');
  await preserveFinalOracle(file, before, after, [file + '::test_old']);
  await assert.rejects(preserveFinalOracle(file, before, after, [file + '::test_other']),
    /rewrites historical test definitions/);
});
