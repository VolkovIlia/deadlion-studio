import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { campaign, host } from './campaign-replay-fixture.mjs';
import { digest, read, snapshot } from '../plugins/deadlion/omp/evidence.mjs';
import { receiptFor } from '../plugins/deadlion/omp/gate-receipt.mjs';
import { collectOperation, operationStatus, parkOperation, startOperation } from '../plugins/deadlion/omp/operations.mjs';
import { reusableReceipt } from '../plugins/deadlion/omp/task-verification.mjs';
import { reservation, state } from '../plugins/deadlion/omp/refactor-state.mjs';
import { recoveryContext } from '../plugins/deadlion/omp/recovery.mjs';

const note = '# T1\nImplemented.\n';

test('the owning campaign wakes once when the worker seals after the stop window', async t => {
  const f = await campaign(t, {single:true});
  f.ctx.mode = 'rpc';
  const {promise:permit, resolve:release} = Promise.withResolvers();
  const wakes = [];
  f.controller.pi.sendMessage = (message, options) => wakes.push({message, options});
  await writeFile(join(f.cwd, 'T1.md'), note);
  const task = f.attempt;
  const job = await startOperation(task, async signal => {
    await permit;
    return f.controller.fullCheck(task, signal, f.ctx, true);
  }, f.controller.signal(f.ctx), 'verification', f.ctx.sessionManager.getSessionId());
  await f.controller.session_stop({}, f.ctx);
  assert.equal(task.state, 'PENDING');
  assert.equal(wakes.length, 0);
  release();
  await until(async () => (await read(join(task.directory, 'task.json'))).lastOperation.status === 'COMPLETE');
  await until(() => wakes.length > 0);
  assert.equal(wakes.length, 1, 'worker completion must start exactly one owner turn, not wait for user input');
  assert.equal(wakes[0].options.triggerTurn, true);
  assert.match(wakes[0].message.content, /final verification/i);
  assert.ok((await operationStatus(task, job.id)).collected);
  assert.equal((await read(state(f.directory))).results.T1.task, task.id);
});

test('an aborted competing collector cannot strand a sealed campaign or wake the model to poll it', async t => {
  const f = await campaign(t, {single:true});
  f.ctx.mode = 'rpc';
  const wakes = [];
  f.controller.pi.sendMessage = message => wakes.push(message.content);
  await writeFile(join(f.cwd, 'T1.md'), note);
  const task = f.attempt;
  const job = await startOperation(task, signal => f.controller.fullCheck(task, signal, f.ctx, true),
    f.controller.signal(f.ctx), 'verification', f.ctx.sessionManager.getSessionId());
  const hold = Promise.withResolvers(), entered = Promise.withResolvers();
  const local = new AbortController();
  const first = collectOperation(task, job.id, async (report, signal) => {
    entered.resolve();
    await hold.promise;
    return reusableReceipt(task, report, signal, true);
  }, local.signal);
  await entered.promise;
  await f.controller.session_stop({}, f.ctx);
  assert.equal(task.state, 'PENDING');
  assert.deepEqual(wakes, []);
  local.abort();
  hold.resolve();
  assert.equal((await first).operation.state, 'PENDING');
  await until(() => wakes.length > 0);
  assert.equal(wakes.length, 1);
  assert.match(wakes[0], /final verification/i);
  assert.ok((await operationStatus(task, job.id)).collected);
  assert.equal((await read(state(f.directory))).results.T1.task, task.id);
});

test('only the matching owner handoff charges a delivered recovery, exactly once', async t => {
  const f = await campaign(t, {single:true});
  const task = f.attempt;
  f.ctx.mode = 'rpc';
  const messages = [];
  f.controller.pi.sendMessage = message => messages.push({role:'custom', ...message});
  await writeFile(join(f.cwd, 'T1.md'), 'Wrong heading.\n');
  const job = await startOperation(task, signal => f.controller.fullCheck(task, signal, f.ctx, true),
    f.controller.signal(f.ctx), 'verification', f.ctx.sessionManager.getSessionId());
  await until(async () => (await operationStatus(task, job.id)).status === 'COMPLETE');
  task.state = 'PENDING';
  f.controller.wakeCampaign(task, f.ctx, job);
  await until(() => messages.length > 0);
  const pending = task.recovery.pending;
  assert.ok(pending && messages[0].content === pending.message);
  const before = task.corrections;
  const other = {...f.ctx, sessionManager:{getSessionId:() => 'different'}};
  f.controller.tasks.set('different', task);
  await recoveryContext(f.controller, {messages}, other);
  await recoveryContext(f.controller, {messages:[{...messages[0], content:'not this recovery'}]}, f.ctx);
  assert.equal(task.corrections, before);
  await recoveryContext(f.controller, {messages}, f.ctx);
  await recoveryContext(f.controller, {messages}, f.ctx);
  assert.equal(task.corrections, before + 1);
  assert.equal(task.recovery.pending, undefined);
});

async function until(condition) {
  const end = Date.now() + 10000;
  while (!await condition()) {
    assert.ok(Date.now() < end, 'worker did not finish');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

async function priorOperation(f, integration) {
  const task = f.attempt;
  await writeFile(join(f.cwd, 'T1.md'), note);
  const source = digest(JSON.stringify(await snapshot(f.cwd)));
  const verifier = {...task.tools, integration};
  const job = await startOperation(task, () => receiptFor(task,
    [{name:'functional verification',status:'NOT VERIFIED',reason:'Old verifier refused the candidate'}],
    [], source, source, Date.now(), verifier, undefined, true), undefined, 'verification', f.ctx.sessionManager.getSessionId());
  await until(async () => (await operationStatus(task, job.id)).status === 'COMPLETE');
  await parkOperation(task);
  return job;
}

for (const version of ['previous', 'current']) test('cold resume of a ' + version + ' verifier refusal', async t => {
  const f = await campaign(t, {single:true, start:'run'});
  const task = f.attempt;
  const job = await priorOperation(f, version === 'previous' ? digest('previous release') : task.tools.integration);
  const before = await read(reservation(f.directory));
  const replay = host(f.cwd, f.branch);
  await replay.prompt();
  const current = await replay.controller.taskFor(replay.ctx);
  assert.equal(current.id, task.id);
  const pointer = current.lastOperation;
  assert.equal((await read(reservation(f.directory))).task, before.task);
  if (version === 'current') {
    assert.equal(pointer.id, job.id, 'current verifier failure must be collected, not retried');
    await replay.controller.session_shutdown({}, replay.ctx);
    return;
  }
  assert.notEqual(pointer.id, job.id, 'old sealed refusal must trigger a fresh gate in the same reservation');
  assert.equal(pointer.source, job.source);
  assert.equal(current.baselineHash, task.baselineHash);
  await replay.controller.session_stop({}, replay.ctx);
  const accepted = (await read(state(f.directory))).results.T1;
  assert.equal(accepted.source, job.source);
  assert.equal(accepted.task, task.id);
  assert.equal((await read(accepted.receipt)).status, 'PASS');
  assert.deepEqual(current.operations, [job.id, pointer.id]);
});

for (const condition of ['manual', 'changed policy']) test('upgrade does not grant a retry for ' + condition, async t => {
  const f = await campaign(t, {single:true, start:condition === 'manual' ? 'manual' : 'run'});
  const task = f.attempt;
  const job = await priorOperation(f, digest('previous release'));
  if (condition === 'changed policy') await writeFile(task.policyFile, '{}');
  const replay = host(f.cwd, f.branch);
  const message = await replay.prompt();
  const stored = await read(join(task.directory, 'task.json'));
  assert.deepEqual(stored.operations, [job.id]);
  assert.equal(stored.lastOperation.collected, undefined);
  assert.deepEqual((await read(state(f.directory))).results, {});
  assert.equal((await read(reservation(f.directory))).task, task.id);
  if (condition === 'changed policy') assert.match(message, /policy changed/i);
  else await replay.controller.session_shutdown({}, replay.ctx);
});
