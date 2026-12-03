import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { applicableScope, changedArea, coverageFor } from '../plugins/deadlion/omp/coverage.mjs';
import { digest, save } from '../plugins/deadlion/omp/evidence.mjs';
import { missionPreflight } from '../plugins/deadlion/omp/mission-preflight.mjs';
import { verifyConstraints } from '../plugins/deadlion/omp/refactor-constraints.mjs';
import { bindTestEvidence } from '../plugins/deadlion/omp/gate.mjs';

const modules = ['tests/contracts/test_codegen_input.py', 'worker/tests/schemas/codegen_test.py'];
const api = 'docs/contracts/workflow-api.yaml';
const manifests = { 'worker/pyproject.toml': [], 'ui/package.json': [] };
const suite = (paths, status = 'PASS') => ({ name: 'pytest', status,
  coverage: { type: 'functional', paths, argv: ['pytest', ...modules] } });

test('pytest modules under tests trees need successful evidence scoped to the module', () => {
  const area = changedArea(modules, manifests);
  const report = checks => coverageFor(area, checks).map(row => row.status);
  assert.deepEqual(report([suite(modules)]), ['VERIFIED', 'VERIFIED']);
  assert.deepEqual(report([suite(modules, 'FAIL'), suite(['worker'])]), ['NOT VERIFIED', 'VERIFIED']);
  assert.deepEqual(report([suite(['tests/contracts/test_codegen_output.py', 'ui'])]), ['NOT VERIFIED', 'NOT VERIFIED']);
});

test('shared interfaces and manifests still require all affected components, including fixtures under tests', () => {
  const paths = [api, 'contracts/test_client.py', 'tests/contracts/helpers.py',
    'worker/tests/contracts/fixtures/test_codegen_input.proto', 'tests/schemas/test_input.json',
    'tests/migrations/0001.sql', 'tests/include/workflow.h', 'worker/pyproject.toml',
    'worker/tests/fixtures/CMakeLists.txt'];
  const area = changedArea(paths, manifests);
  const partial = coverageFor(area, [suite([...paths, 'worker'])]);
  for (const row of partial) {
    assert.equal(row.status, 'NOT VERIFIED', row.path);
    assert.deepEqual(row.affectedComponents, ['ui', 'worker'], row.path);
  }
  assert.ok(coverageFor(area, [suite(['worker', 'ui'])]).every(row => row.status === 'VERIFIED'));
  const metadata = changedArea(['tests/contracts/fixtures/verification.json'], manifests);
  const [row] = coverageFor(metadata, [suite(['.'])]);
  assert.equal(row.status, 'NOT VERIFIED');
  assert.match(row.reason, /artifact check/);
});

test('preflight admits a file-scoped pytest module without granting component scope for its API', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dl-coverage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const baseline = { root, files: { ...manifests, [api]: [], [modules[0]]: [] } };
  await save(join(root, 'baseline.json'), baseline);
  const step = (id, path) => ({ id, scope: [path], checks: [], unsupported: [], depends: [] });
  const steps = { T4: step('T4', api), T14: step('T14', modules[0]) };
  const preflight = scope => missionPreflight({ root, directory: root, baselineHash: digest(JSON.stringify(baseline)),
    policy: { checks: [{ name: 'contracts', argv: ['pytest', modules[0]], type: 'functional', scope }] } }, steps);
  const scoped = await preflight([modules[0], api, 'worker']);
  assert.deepEqual(scoped.eligible.map(s => s.id), ['T14']);
  assert.equal(scoped.missing.length, 1);
  assert.match(scoped.missing[0], /T4.*docs\/contracts\/workflow-api.yaml.*uncovered components: ui/);
  const unrelated = await preflight([api]);
  assert.deepEqual(unrelated.eligible, []);
  const moduleGap = unrelated.missing.find(message => message.startsWith('T14'));
  assert.match(moduleGap, /scoped functional check/);
  assert.doesNotMatch(moduleGap, /shared interface/);
});

const challenge = 'a'.repeat(64);
const components = { 'pyproject.toml': [], 'worker/pyproject.toml': [] };
const witnessStep = component => ({ name: `workflow ${component}`, type: 'functional', campaignCatalog: true,
  scope: [api, modules[0]], argv: ['pytest', modules[0]], interfaceWitness: { path: api, component, challenge } });
const witnessed = step => ({ name: 'plan: ' + step.name, status: 'PASS', executed: true, data: { code: 0 },
  coverage: { ...step, paths: step.scope, execution: { passed: 1, incomplete: false } } });

test('component witnesses bind only the named shared path and one literal component each', () => {
  const other = 'docs/contracts/other.yaml';
  const area = changedArea([api, other, modules[0], 'worker/value.py'], components);
  const root = witnessed(witnessStep('.')), worker = witnessed(witnessStep('worker'));
  const report = checks => coverageFor(area, checks);
  for (const checks of [[root], [worker], [root, root]])
    assert.equal(report(checks)[0].status, 'NOT VERIFIED');
  const full = report([root, worker]);
  assert.deepEqual(full.map(row => row.status), ['VERIFIED', 'NOT VERIFIED', 'VERIFIED', 'NOT VERIFIED']);
  assert.deepEqual(full[0].evidence.map(e => e.interfaceWitness), [root, worker].map(c => c.coverage.interfaceWitness));
  assert.ok(full[0].evidence.every(e => !e.declaredScope.includes('.')));
  assert.equal(full[2].evidence[0].interfaceWitness, undefined);
});

test('invalid grants and incomplete or borrowed witnesses cannot certify an interface', () => {
  const area = changedArea([api], components);
  const root = witnessed(witnessStep('.')), good = witnessed(witnessStep('worker'));
  const claim = good.coverage;
  const invalid = [
    { executed: false }, { status: 'FAIL' }, { borrowed: { receiptHash: challenge } }, { data: { code: 1 } },
    ...[{ campaignCatalog: false }, { type: 'oracle' }, { execution: { passed: 0, incomplete: false } },
      { execution: { passed: 1, incomplete: true } }, { execution: { passed: 1 } },
      { interfaceWitness: { ...claim.interfaceWitness, challenge: 'wrong' } },
      { paths: ['.'] }, { interfaceWitness: { ...claim.interfaceWitness, path: modules[0] } },
    ].map(delta => ({ coverage: { ...claim, ...delta } })),
  ];
  for (const delta of invalid)
    assert.equal(coverageFor(area, [root, { ...good, ...delta }])[0].status, 'NOT VERIFIED', JSON.stringify(delta));
  for (const path of ['pyproject.toml', 'tests/contracts/verification.json', 'tests/contracts/Makefile']) {
    const checks = [root, good].map(c => ({ ...c, coverage: { ...c.coverage, paths: [path],
      interfaceWitness: { ...c.coverage.interfaceWitness, path } } }));
    assert.equal(coverageFor(changedArea([path], components), checks)[0].status, 'NOT VERIFIED', path);
  }
});

test('catalog milestone constraints reject substituted, absent and incomplete witness evidence', () => {
  const steps = [witnessStep('.'), witnessStep('worker')], task = { policy: { checks: steps } };
  const milestone = { id: 'T4', scope: [api], checks: [], unsupported: [] };
  const good = witnessed(steps[1]);
  const verdict = second => {
    const rows = [witnessed(steps[0]), second, suite(['.'])];
    verifyConstraints(milestone, task, [api], rows);
    return rows.at(-1).status;
  };
  assert.equal(verdict(good), 'PASS');
  for (const delta of [{ interfaceWitness: undefined }, { interfaceWitness: steps[0].interfaceWitness },
    { interfaceWitness: { ...steps[1].interfaceWitness, challenge: 'b'.repeat(64) } }, { paths: ['.'] },
    { argv: ['pytest'] }, { campaignCatalog: false }, { execution: { passed: 2, incomplete: true } }])
    assert.equal(verdict({ ...good, coverage: { ...good.coverage, ...delta } }), 'NOT VERIFIED');
  assert.equal(verdict({ ...good, borrowed: { receiptHash: challenge } }), 'NOT VERIFIED');
  assert.equal(verdict({ ...good, executed: false }), 'NOT VERIFIED');
});

test('gate binds local test counts and component identity only under the active catalog grant', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dl-witness-run-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const step = { ...witnessStep('.'), argv: ['npm', 'test', '--', 'consumer.test.mjs'],
    scope: [api], requireTestCount: 'catalog' };
  const task = { catalogRevision: challenge, policy: { campaignGrant: challenge } };
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  env.npm_config_cache = join(root, '.npm-cache');
  env.npm_config_userconfig = join(root, '.npmrc');
  const run = () => {
    const observed = spawnSync(step.argv[0], step.argv.slice(1), { cwd: root, env, encoding: 'utf8' });
    assert.ifError(observed.error);
    const check = { name: 'plan: ' + step.name, executed: true, status: observed.status === 0 ? 'PASS' : 'FAIL',
      data: { code: observed.status, stdout: observed.stdout, stderr: observed.stderr } };
    bindTestEvidence(check, step, task);
    return check;
  };
  await writeFile(join(root, 'package.json'), JSON.stringify({scripts: {test: 'node --test'}}));
  const path = join(root, 'consumer.test.mjs');
  await writeFile(path, `import test from 'node:test'; import assert from 'node:assert/strict';
    import {readFileSync} from 'node:fs'; test('API version', () => assert.equal(readFileSync(${JSON.stringify(api)}, 'utf8'), 'version: 1'));`);
  const area = changedArea([api], { 'package.json': [] });
  await mkdir(join(root, 'docs/contracts'), { recursive: true });
  await writeFile(join(root, api), 'version: 1');
  const passed = run();
  const [verified] = coverageFor(area, [passed]);
  assert.equal(verified.status, 'VERIFIED', JSON.stringify(passed));
  assert.deepEqual(verified.evidence[0].interfaceWitness, step.interfaceWitness);
  const ungranted = { ...passed };
  bindTestEvidence(ungranted, step, {policy: {}});
  assert.equal(ungranted.status, 'NOT VERIFIED');
  await writeFile(join(root, api), 'version: 2');
  assert.equal(run().status, 'FAIL');
  await writeFile(path, `import test from 'node:test'; test.skip('API version', () => {});`);
  assert.equal(run().status, 'NOT VERIFIED');
});

test('npm witness counts completed tests, not passing files, suites or arbitrary stdout', () => {
  const step = { ...witnessStep('worker'), argv: ['npm', 'test', '--', 'workflow.test.ts'], requireTestCount: 'catalog' };
  const task = { catalogRevision: challenge, policy: { campaignGrant: challenge } };
  const bind = text => {
    const check = { status: 'PASS', executed: true, data: { code: 0, stdout: text, stderr: '' } };
    bindTestEvidence(check, step, task);
    return check;
  };
  for (const text of [
    ' Test Files  1 passed (1)\n      Tests  2 passed (2)',
    'Test Suites: 1 passed, 1 total\nTests:       2 passed, 2 total',
    'TAP version 13\n1..2\n# tests 2\n# pass 2\n# fail 0\n# skipped 0',
  ]) {
    const check = bind(text);
    assert.equal(check.status, 'PASS', text);
    assert.equal(check.coverage.execution.passed, 2, text);
  }
  for (const text of [' Test Files  1 passed (1)', 'Test Suites: 1 passed, 1 total', '1 passed',
    '      Tests  0 passed (0)', '      Tests  2 passed (3)', '      Tests  1 passed | 1 skipped (2)',
    'Tests: 1 passed, 2 total', 'Tests: 1 skipped, 1 passed, 2 total',
    '# tests 2\n# pass 1', '# tests 2\n# pass 2\n# todo 1'])
    assert.equal(bind(text).status, 'NOT VERIFIED', text);
});

test('a witness suite cannot fulfill a milestone on test-only edits', () => {
  const policy = { checks: [witnessStep('.'), witnessStep('worker')] };
  const step = { id: 'T4', scope: [api, modules[0]], checks: [], unsupported: [] };
  const checks = policy.checks.map(witnessed);
  verifyConstraints(step, { policy }, [modules[0]], checks);
  assert.equal(checks.at(-1).status, 'NOT VERIFIED');
  assert.ok(checks.at(-1).reason.includes(api), checks.at(-1).reason);
});

test('declarations and receipts cannot mix challenges or backfill a partial witness set with legacy scope', () => {
  const area = changedArea([api], components), root = witnessed(witnessStep('.')), worker = witnessed(witnessStep('worker'));
  const different = witnessed({ ...witnessStep('worker'), interfaceWitness: {
    path: api, component: 'worker', challenge: 'b'.repeat(64) } });
  for (const [checks, expected] of [
    [[root, different], false], [[root, suite(['worker'])], false], [[root, worker], true],
    [[worker, suite(['.'])], true], [[root, different, worker], true],
  ]) {
    assert.equal(applicableScope(area[0], checks.map(c => c.coverage)).covered, expected);
    assert.equal(coverageFor(area, checks)[0].status, expected ? 'VERIFIED' : 'NOT VERIFIED');
  }
});
