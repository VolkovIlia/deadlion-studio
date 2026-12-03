import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EngineeringSession } from '../plugins/deadlion/omp/performance.mjs';
import { recoveryContext } from '../plugins/deadlion/omp/recovery.mjs';
import { milestonePrompt } from '../plugins/deadlion/omp/refactor.mjs';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'deadlion-handoff-'));
  const key = 'owner';
  const ctx = { cwd: directory, agent: {kind:'main'}, sessionManager: { getSessionId: () => key } };
  const sent = [];
  const controller = new EngineeringSession({sendMessage: value => sent.push(structuredClone(value))});
  const activate = async (id, taskId = `attempt-${id}`, revision = 3) => {
    const step = {id, scope:[`${id}.py`], change:`Implement ${id}`, checks:[`suite-${id}`], advisory:[]};
    const task = {id:taskId, directory, cwd:directory, mode:'Standard', autonomous:true, receipts:[], corrections:0,
      refactor:{id, step, campaign:'mission', planHash:`hash-${revision}`, revision, session:key}};
    controller.tasks.set(key, task);
    await controller.prepareTask(task, ctx);
    return task;
  };
  const deliver = async (task, next) => {
    await controller.deliverHandoff(task, ctx, key, next);
    return { role:'custom', ...sent.pop() };
  };
  const fail = async (task, receipt = `receipt-${task.id}`) => {
    // Like the field report, the diagnostic contains no milestone identifier.
    const reason = 'pytest_asyncio/plugin.py:208: PytestDeprecationWarning: The configuration option ' +
      '"asyncio_default_fixture_loop_scope" is unset.\nThe event loop scope for asynchronous fixtures will default to';
    task.last = {status:'FAIL', receipt, failures:[{name:'functional check', reason}]};
    task.lastOperation = {id:`op-${task.id}`, task:task.id, session:key, collected:1, report:{receipt}};
    const result = await controller.correction(task, {}, ctx);
    return deliver(task, result.reason);
  };
  const context = async (messages, owner = ctx) =>
    (await recoveryContext(controller, {messages}, owner))?.messages ?? messages;
  t.after(() => { controller.release(ctx, controller.tasks.get(key)); return rm(directory, {recursive:true, force:true}); });
  return {activate, fail, context, deliver, controller, ctx, key};
}

function assertLive(message, id) {
  for (const value of [`Milestone ${id}`, `${id}.py`, `Implement ${id}`, `suite-${id}`, 'replan'])
    assert.ok(message.content.includes(value), `Missing ${value} in ${message.content}`);
}

test('a delayed T11 operation, including the unstamped pre-upgrade copy, wakes T18 instead', async t => {
  const f = await fixture(t);
  const old = await f.fail(await f.activate('T11', 'old-attempt', 2));
  const live = await f.activate('T18');
  const user = {role:'user', content:old.content, customType:'deadlion.operation'};
  const other = {role:'custom', customType:'session-stop-continuation', content:old.content};
  const thirdParty = {...other, customType:'another.extension'};
  const legacy = {role:'custom', attribution:'user', customType:'deadlion.operation', content:old.content};
  for (const delivery of [old, legacy]) {
    const messages = [user, other, thirdParty, delivery];
    const result = await f.context(messages);
    assert.deepEqual(result.slice(0, -1), messages.slice(0, -1));
    assertLive(result.at(-1), 'T18');
    assert.doesNotMatch(result.at(-1).content, /T11|old-attempt/);
    assert.equal(messages.at(-1).content, old.content, 'persisted history is unchanged');
    assert.deepEqual(await f.context([delivery, user]), [user], 'historical wake cannot overrule newer user input');
    const policy = {role:'custom', customType:'deadlion.policy', content:'Check the effective policy.'};
    const decorated = await f.context([delivery, policy]);
    assertLive(decorated[0], 'T18');
    assert.equal(decorated.at(-1), policy);
  }
  assert.equal(live.corrections, 0);
});

test('a superseded recovery cannot consume the new attempt even on the same receipt and task', async t => {
  const f = await fixture(t);
  const task = await f.activate('T11');
  const first = await f.fail(task);
  const retry = await f.fail(task);
  assert.notEqual(first.content, retry.content);
  const stale = await f.context([first]);
  assertLive(stale.at(-1), 'T11');
  assertLive((await f.context([{...first, content:retry.content}])).at(-1), 'T11');
  assert.equal(task.corrections, 0);
  assert.deepEqual(await f.context([first, retry]), [retry]);
  assert.equal(task.corrections, 1);
  assert.deepEqual(await f.context([retry]), [retry]);
  assert.equal(task.corrections, 1);
});

test('accepted progression targets its successor, not the worker that finished', async t => {
  const f = await fixture(t);
  const done = await f.activate('T17');
  done.last = {status:'PASS', receipt:'receipt-T17'};
  done.lastOperation = {id:'worker', task:done.id, session:f.key, collected:1, report:done.last};
  const target = await f.activate('T18');
  const text = `Verified milestone T17. Same mission mission. ${milestonePrompt(target.refactor.step)}`;
  const notice = await f.deliver(done, text);
  assert.deepEqual(await f.context([notice]), [notice]);
  assert.equal(target.corrections, 0);
  done.lastOperation.session = 'foreign-worker';
  assert.equal((await f.deliver(done, text)).content, undefined);
  done.lastOperation.session = f.key;
  done.last.status = 'FAIL';
  assert.equal((await f.deliver(done, text)).content, undefined, 'prose cannot attest an accepted milestone');
  for (const [field, value] of [['revision', 4], ['planHash', 'updated']]) {
    const previous = target.refactor[field];
    target.refactor[field] = value;
    assertLive((await f.context([notice])).at(-1), 'T18');
    target.refactor[field] = previous;
  }
  target.refactor.campaign = 'another';
  assert.deepEqual(await f.context([notice]), []);
  await f.activate('T18', 'new-attempt');
  assertLive((await f.context([notice])).at(-1), 'T18');
});

test('foreign, stopped and unowned deliveries cannot grant work or charge recovery', async t => {
  const f = await fixture(t);
  const task = await f.activate('T18');
  const notice = await f.fail(task);
  const foreign = {...f.ctx, sessionManager:{getSessionId:() => 'other'}};
  assert.deepEqual(await f.context([notice], foreign), []);
  task.refactor.session = 'other';
  f.controller.tasks.set('other', task);
  assert.deepEqual(await f.context([notice], foreign), []);
  assert.deepEqual(await f.context([notice], {...f.ctx, agent:{kind:'sub'}}), []);
  assert.deepEqual(await f.context([notice]), []);
  task.refactor.session = f.key;
  task.state = 'CANCELLED';
  assert.deepEqual(await f.context([notice]), []);
  assert.equal(task.corrections, 0);
});

test('a live legacy recovery still charges once with the owned collected receipt', async t => {
  const f = await fixture(t);
  const task = await f.activate('T18');
  const {content} = await f.fail(task);
  const legacy = {role:'custom', customType:'deadlion.operation', content};
  assert.deepEqual(await f.context([legacy]), [legacy]);
  assert.equal(task.corrections, 1);
  assert.deepEqual(await f.context([legacy]), [legacy]);
  assert.equal(task.corrections, 1);
});

test('a collected baseline still wakes the candidate when the last stop recorded PENDING', async t => {
  const f = await fixture(t);
  const task = await f.activate('T18');
  task.state = 'PENDING';
  task.lastOperation = {id:'baseline', task:task.id, session:f.key, collected:1,
    report:{purpose:'baseline', receipt:'baseline-report'}};
  const instruction = 'Baseline collected. Verify the candidate on the same task.';
  const notice = await f.deliver(task, instruction);
  task.baselineReceipt = 'baseline-report';
  const legacy = {role:'custom', customType:'deadlion.operation', content:instruction};
  assert.deepEqual(await f.context([legacy]), [legacy]);
  assert.equal(notice.content, instruction);
  assert.deepEqual(await f.context([notice]), [notice]);
  assert.equal(task.corrections, 0);
});
