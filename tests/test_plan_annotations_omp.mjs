import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, rename, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { bytes, campaign, host, milestone } from './campaign-replay-fixture.mjs';
import { classifyCampaign } from '../plugins/deadlion/omp/campaign-replay.mjs';
import { annotationOnly } from '../plugins/deadlion/omp/plan-annotations.mjs';
import { read, save } from '../plugins/deadlion/omp/evidence.mjs';
import { completeMilestone, finalRefactorTask, saveCampaignFinal } from '../plugins/deadlion/omp/refactor.mjs';
import { reservation, state } from '../plugins/deadlion/omp/refactor-state.mjs';

const plan = 'Status: active\nGoal: Keep the original goal.\n\nApproved background.\n\n' +
  milestone('T1').replace('Files: T1.md', 'Files: T1.md, plan.md').replace('[x]', '[ ]') + milestone('T2', 'T1');
const annotated = plan.replace('- [ ] done', '\nПроверены файлы `src/example.py`: результат получен.\n\n' +
  'Изменён `case(x)`; необходим фактический запуск.\n\n- [x] done');
const candidate = '# T1\nActual candidate, independent of the progress note.\n';
const workingPlan = f => join(f.cwd, 'plan.md');

test('annotations preserve original paragraph boundaries and literal fenced examples', () => {
  assert.equal(annotationOnly(plan, annotated), true);
  assert.equal(annotationOnly(plan, plan.replace('[ ]', '[x]')), true);
  assert.equal(annotationOnly(plan, plan.replace('Approved background.', 'Approved background.\nwith a changed requirement.')), false);
  assert.equal(annotationOnly(plan, plan.replace('Goal: Keep the original goal.', 'Goal: Keep the original goal.\nplus a second goal.')), false);
  const code = `${plan}\n\`\`\`markdown\n- [ ] done\n\`\`\`\n`;
  assert.equal(annotationOnly(code, code.replace('markdown\n-', 'markdown\nsome code\n-')), false);
  assert.equal(annotationOnly(code, code.replace('markdown\n- [ ]', 'markdown\n- [x]')), false);
});

test('legacy ignored registered plan recovers without staging or hiding source changes', async t => {
  const f = await campaign(t, { plan, start: 'manual', ignoredPlan: true });
  const original = await read(join(f.directory, 'global.json'));
  assert.equal(Object.hasOwn(original.baseline.files, 'plan.md'), false);
  const old = await editCandidate(f);
  assert.equal((await classifyCampaign(f.ctx, f.attempt)).kind, 'active');
  assertRecoveryIndex(f);
  const fresh = await f.verify('verify');
  await assertRecovery(f, f.attempt, old, fresh.receipt);
});

function assertRecoveryIndex(f) {
  const info = execFileSync('git', ['ls-files', '--stage', '--', 'plan.md'], { cwd: f.cwd });
  assert.equal(info.length, 0, 'an ignored plan never becomes staged');
}

test('ignored plan drift without a reservation cannot certify final comparison', async t => {
  const f = await campaign(t, { single: true, ignoredPlan: true, start: 'manual' });
  await writeFile(join(f.cwd, 'T1.md'), candidate);
  const report = await f.controller.fullCheck(f.attempt, undefined, f.ctx);
  await completeMilestone(f.attempt, report);
  const final = await finalRefactorTask(f.ctx);
  const proof = await f.controller.fullCheck(final, undefined, f.ctx);
  assert.equal(proof.status, 'PASS', JSON.stringify(proof.failures));
  await writeFile(workingPlan(f), f.plan.replace('Status: active', 'Status: active\nGoal: Different objective'));
  assert.notEqual((await f.controller.fullCheck(final, undefined, f.ctx)).status, 'PASS');
  await assert.rejects(finalRefactorTask(f.ctx), /plan|checkout/i);
  await assert.rejects(saveCampaignFinal(final, proof), /plan|checkpoint/i);
  assert.equal((await read(state(f.directory))).status, 'ACTIVE');
});

async function editCandidate(f) {
  await writeFile(join(f.cwd, 'T1.md'), candidate);
  const old = await f.controller.fullCheck(f.attempt, undefined, f.ctx);
  assert.equal(old.status, 'PASS', JSON.stringify(old.failures));
  await writeFile(workingPlan(f), annotated);
  return old;
}

async function assertRecovery(f, task, prior, receipt) {
  assert.equal(task.id, f.attempt.id);
  assert.equal(await bytes(workingPlan(f)), plan);
  const archive = join(task.directory, 'plan-annotations', task.refactor.annotationRecovery + '.json');
  assert.equal((await read(archive)).text, annotated);
  assert.equal(await bytes(join(f.cwd, 'T1.md')), candidate);
  const fresh = await read(receipt);
  assert.notEqual(receipt, prior.receipt);
  assert.equal(fresh.status, 'PASS');
  assert.equal(fresh.task, f.attempt.id);
  assert.equal(fresh.source, prior.source, 'same checkout hash must not reuse the old PASS');
  assert.ok(fresh.receiptScope.executedRequiredChecks > 0);
  assert.ok(fresh.checks.some(c => c.executed && c.status === 'PASS' && c.coverage?.paths?.includes('T1.md')));
  assert.equal((await read(prior.receipt)).status, 'PASS');
  assert.equal((await read(state(f.directory))).baseline, f.current.baseline);
}

test('owner Continue repairs T1 without slash or handoff; same bytes require a new gate', async t => {
  const f = await campaign(t, { plan });
  const old = await editCandidate(f);
  const baseline = await bytes(join(f.directory, 'global.json'));
  const parked = await classifyCampaign(f.ctx, f.attempt, undefined, { reconsider: false });
  assert.equal(parked.kind, 'diverged');
  const reservationBefore = await bytes(reservation(f.directory));
  await f.controller.transition('refactor status', f.ctx);
  assert.equal(await bytes(reservation(f.directory)), reservationBefore);
  assert.equal(await bytes(workingPlan(f)), annotated);
  const replay = host(f.cwd, f.branch);
  assert.doesNotMatch(await replay.prompt(), /WAITING|NOT VERIFIED.*Working plan/);
  const resumed = await replay.controller.taskFor(replay.ctx);
  assert.equal(resumed?.id, f.attempt.id);
  await assert.rejects(completeMilestone(resumed, old), /fresh|stale/i);
  assert.deepEqual((await read(state(f.directory))).results, {});
  await replay.controller.session_stop({}, replay.ctx);
  const result = (await read(state(f.directory))).results.T1;
  await assertRecovery(f, resumed, old, result.receipt);
  assert.equal(await bytes(join(f.directory, 'global.json')), baseline);
  assert.equal((await read(reservation(f.directory))).id, 'T2');
});

for (const route of ['verify', 'stop']) test('live manual owner repairs at ' + route + ' without granting handoff', async t => {
  const f = await campaign(t, { start: 'manual', plan });
  const old = await editCandidate(f);
  if (route === 'verify') {
    const reply = await f.verify('verify');
    assert.equal(reply.status, 'PASS', JSON.stringify(reply));
    await assertRecovery(f, f.attempt, old, reply.receipt);
  } else {
    await f.controller.session_stop({}, f.ctx);
    const result = (await read(state(f.directory))).results.T1;
    assert.ok(result, 'stop must actually verify the annotated candidate');
    await assertRecovery(f, f.attempt, old, result.receipt);
  }
  const current = await read(state(f.directory));
  assert.equal(current.selection.kind, 'manual');
  assert.equal(current.results.T2, undefined);
});

test('annotation recovery refuses foreign owners, semantic or structured edits, pending and changed index', async t => {
  const f = await campaign(t, { plan });
  const path = workingPlan(f);
  const originalTask = await bytes(join(f.attempt.directory, 'task.json'));
  async function refuse(text, ctx = f.ctx, input = f.attempt) {
    await writeFile(path, text);
    assert.notEqual((await classifyCampaign(ctx, input)).kind, 'active');
    assert.equal(await bytes(path), text);
    assert.equal(await bytes(join(f.attempt.directory, 'task.json')), originalTask);
  }
  await refuse(annotated, host(f.cwd, f.branch, 'foreign').ctx);
  for (const [old, replacement] of [['original goal', 'other goal'], ['Approved background.', ''],
    ['Test: Read', 'Test: Skip'], ['### T1: Update', '### T1: Eliminate'], ['Depends: —', 'Depends: T2'],
    ['Проверены', '### Проверены'], ['Проверены', 'Unknown: Проверены'], ['Проверены', '    Проверены'],
    ['Проверены', '- [x] Проверены'], ['Проверены', '```Проверены']]) await refuse(annotated.replace(old, replacement));
  await refuse(annotated, f.ctx, { ...f.attempt, refactor: { ...f.attempt.refactor, revision: 9 } });
  await save(state(f.directory), { ...f.current, pendingRestore: { task: f.attempt.id } });
  await refuse(annotated);
  await save(state(f.directory), f.current);
  await rename(path, path + '.target');
  await symlink(path + '.target', path);
  assert.notEqual((await classifyCampaign(f.ctx, f.attempt)).kind, 'active');
  assert.equal(await bytes(path + '.target'), annotated);
  await unlink(path);
  await rename(path + '.target', path);
  await writeFile(join(f.cwd, 'T1.md'), candidate);
  execFileSync('git', ['add', 'T1.md'], { cwd: f.cwd });
  const index = join(f.cwd, '.git', 'index'), staged = await readFile(index);
  await refuse(annotated);
  assert.deepEqual(await readFile(index), staged);
});

for (const oracle of ['plan.md', 'T1.md']) test('never repairs across changed protected input: ' + oracle, async t => {
  const f = await campaign(t, { plan, policy: { verificationInputs: [oracle] } });
  if (oracle !== 'plan.md') await writeFile(join(f.cwd, oracle), candidate);
  await writeFile(workingPlan(f), annotated);
  assert.notEqual((await classifyCampaign(f.ctx, f.attempt)).kind, 'active');
  assert.equal(await bytes(workingPlan(f)), annotated);
});
