import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { digest, openTask, read, save } from '../plugins/deadlion/omp/evidence.mjs';
import * as gate from '../plugins/deadlion/omp/gate.mjs';
import { collectVerificationOperation, measureBaseline, measureOriginalBaseline } from '../plugins/deadlion/omp/task-verification.mjs';
import { startOperation } from '../plugins/deadlion/omp/operations.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'dl-input-evidence-'));
  t.after(() => rm(root, { force:true, recursive:true }));
  const cwd = join(root, 'checkout');
  await mkdir(cwd);
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(root, 'state');
  t.after(() => previous === undefined ? delete process.env.XDG_STATE_HOME : process.env.XDG_STATE_HOME = previous);
  const task = await openTask({cwd}, 'Fix the application.');
  task.tools.core = 'pinned earlier core';
  return task;
}

function challenge(report) {
  assert.equal(report.status, 'NOT VERIFIED');
  const value = report.failures[0].requalification;
  assert.match(value, /^[a-f0-9]{64}$/);
  return value;
}

test('an autonomous task resumes a loaded Core update with the same baseline and fresh checks', async t => {
  const task = await fixture(t);
  const refused = await gate.verify(task);
  challenge(refused);
  const originalReceipt = await read(refused.receipt);
  const baseline = task.baselineHash;
  task.autonomous = true;
  task.state = 'AWAITING_APPROVAL';
  task.receipts.push(refused.receipt);
  task.last = refused;
  task.fullGate = refused;

  const tools = await gate.verifyToolInputs(task, {}, {coreOnly: true});

  assert.equal(task.state, 'IMPLEMENTATION');
  assert.equal(task.baselineHash, baseline);
  assert.equal(task.tools.core, tools.core);
  assert.equal(task.inputRevisions.at(-1).before.core, 'pinned earlier core');
  assert.equal(task.last, undefined);
  assert.equal(task.fullGate, undefined);
  assert.ok(task.receipts.includes(refused.receipt));
  assert.deepEqual(await read(refused.receipt), originalReceipt);
});

test('baseline and verification operations collect a sealed input refusal, not a measurement', async t => {
  const task = await fixture(t);
  const baseline = task.baselineHash;
  const controller = {verified:new Map()};
  let original;
  for (const evaluator of [gate.verify, measureBaseline, measureOriginalBaseline]) {
    const kind = evaluator === gate.verify ? 'verification' : 'baseline';
    const { id } = await startOperation(task, signal => evaluator(task, signal), undefined, kind);
    const report = await collectVerificationOperation(controller, task, id);
    const value = challenge(report);
    original ??= value;
    assert.equal(value, original);
    const evidence = await read(report.receipt);
    assert.equal(evidence.task, task.id);
    assert.equal(evidence.baselineHash, baseline);
    assert.equal(evidence.checks[0].requalification, value);
    assert.equal(evidence.checks.length, 1);
    assert.equal(task.baselineReceipt, undefined);
  }
});

test('historical text cannot authorize an upgrade; probe once and bind the receipt', async t => {
  const task = await fixture(t);
  const report = await gate.verify(task);
  const evidence = await read(report.receipt);
  const fake = 'f'.repeat(64);
  delete evidence.checks[0].requalification;
  evidence.checks[0].reason = 'Run /deadlion requalify ' + fake;
  report.status = evidence.status = 'FAIL';
  const earlier = {name:'functional tests', status:'FAIL'};
  delete report.failures[0].requalification;
  report.failures[0].reason = evidence.checks[0].reason;
  report.failures.unshift(earlier);
  evidence.checks.unshift(earlier);
  await save(report.receipt, evidence);
  report.receiptHash = digest(JSON.stringify(evidence));
  task.receipts.push(report.receipt);
  assert.equal(await gate.probeLegacyInputs(task, {...report, receiptHash: fake}), undefined);
  const fresh = await gate.probeLegacyInputs(task, report);
  assert.notEqual(challenge(fresh), fake);
  const replay = await gate.probeLegacyInputs(await read(join(task.directory, 'task.json')), report);
  assert.equal(replay.receipt, fresh.receipt);
  assert.equal(await gate.probeLegacyInputs({...task, id:'other'}, report), undefined);
  assert.equal((await read(report.receipt)).checks[1].reason, evidence.checks[1].reason);
});

test('a changed checkout cannot collect a sealed approval request', async t => {
  const task = await fixture(t);
  const {id} = await startOperation(task, async signal => {
    const report = await gate.verify(task, signal);
    await writeFile(join(task.cwd, 'changed'), 'after refusal');
    return report;
  });
  await assert.rejects(collectVerificationOperation({verified:new Map()}, task, id), /checkout changed/);
});

test('replacement of a running verifier cannot collect its old result or start repairs', async t => {
  const task = await fixture(t);
  const installed = join(task.directory, 'installed', 'omp');
  await cp(new URL('../plugins/deadlion/omp/', import.meta.url), installed, {recursive:true});
  const load = name => import(pathToFileURL(join(installed, name)));
  const [ops, verifier, clonedGate] = await Promise.all(['operations.mjs','task-verification.mjs','gate.mjs'].map(load));
  const {id} = await ops.startOperation(task, async signal => {
    await rename(installed, installed + '-removed');
    return clonedGate.verify(task, signal);
  });
  const report = await verifier.collectVerificationOperation({verified:new Map()}, task, id);
  assert.equal(report.status, 'NOT VERIFIED');
  assert.equal(report.failures[0].restartRequired, true);
  assert.equal((await read(report.receipt)).checks[0].restartRequired, true);
  assert.equal(task.lastOperation.status, 'INTERRUPTED');
  assert.equal(task.lastOperation.collected, undefined);
  assert.equal(task.fullGate, undefined);
});

test('an input revision during a failing project check invalidates its verdict', async t => {
  const task = await fixture(t);
  const installed = join(task.directory, 'plugin');
  const omp = join(installed, 'omp');
  await cp(new URL('../plugins/deadlion/omp/', import.meta.url), omp, {recursive:true});
  const core = join(installed, 'skills', 'performance');
  await mkdir(core, {recursive:true});
  const marker = join(core, 'release');
  await writeFile(marker, 'old');
  const [evidence, clonedGate] = await Promise.all(['evidence.mjs','gate.mjs'].map(name =>
    import(pathToFileURL(join(omp, name)))));
  task.policy.tests = ['python3', '-I', '-c',
    `from pathlib import Path; Path(${JSON.stringify(marker)}).write_text('new'); raise SystemExit(1)`];
  task.tools = await evidence.inventory(task.root, task.policy);
  const report = await clonedGate.verify(task);
  assert.ok(report.failures.some(f => f.name === 'functional tests' && f.status === 'FAIL'));
  assert.equal(report.status, 'NOT VERIFIED');
  assert.equal(report.failures.find(f => f.name === 'verification').restartRequired, true);
});
