import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { registerPerformance } from '../plugins/deadlion/omp/performance.mjs';
const performance = pi => registerPerformance(pi, { toolDriven:false });
import { digest, read, save, snapshot } from '../plugins/deadlion/omp/evidence.mjs';
import { acknowledgeCheckout, checkoutBytes, movedCheckout, observeVerifiedCommit, resolveTaskInput } from '../plugins/deadlion/omp/task-input.mjs';
import { bytes, campaign, connected, defer, historical, host, interruptedRestore, liveOwner, milestone, taskDirectories } from './campaign-replay-fixture.mjs';
import { completeMilestone } from '../plugins/deadlion/omp/refactor.mjs';
import { planSource, revisePlan } from '../plugins/deadlion/omp/refactor-plan.mjs';
import { deferMilestone, optional, reservation, state } from '../plugins/deadlion/omp/refactor-state.mjs';
import { selectManualMilestone } from '../plugins/deadlion/omp/campaign-replay.mjs';

test('released attempt replays as a waiting campaign, never a writable engineering task', async t => {
  const f = await campaign(t);
  const failure = await defer(f);
  const evidence = await historical(f);
  const directories = await taskDirectories();
  const { execution } = await optional(state(f.directory));
  assert.equal(execution.usage.input, 13);
  for (const client of [f, host(f.cwd, f.branch)]) {
    const { controller, ctx } = client;
    const response = await client.prompt();
    assert.match(response, /WAITING\s*·\s*NOT VERIFIED/);
    assert.ok(response.includes(f.current.id));
    assert.ok(response.includes(failure.failures[0].reason));
    assert.match(response, /\bT2\b[^\n]*\bT1\b/);
    assert.doesNotMatch(response, /\/deadlion refactor retry/);
    assert.match(response, /NOT VERIFIED until its blocker or checkpoint changes/);
    assert.doesNotMatch(response, /ENOENT|Continue authorized work using native OMP tools/);
    assert.equal(await controller.tool_call({ toolName: 'read', input: { path: 'T1.md' } }, ctx), undefined);
    const todo = {toolName:'todo', input:{op:'done',task:'Report the blocked milestone'}};
    assert.equal(await controller.tool_call(todo, ctx), undefined);
    await controller.tool_result({...todo,content:[{type:'text',text:'No open items'}]}, ctx);
    assert.match((await client.verify('verify')).reason, /NOT VERIFIED/);
    for (const toolName of ['write', 'edit', 'bash', 'eval', 'deadlion_verify', 'task'])
      assert.equal((await controller.tool_call({ toolName, input: { path: 'T1.md' } }, ctx))?.block, true, toolName);
    // A waiting campaign still accepts the native recovery actions.
    for (const action of ['replan', 'reconcile', 'retry'])
      assert.notEqual((await controller.tool_call({ toolName: 'deadlion_verify',
        input: { action, reason: 'recover', path: 'plan.md' } }, ctx))?.block, true, action);
    // The owner may amend the registered plan, but no other checkout file.
    assert.equal(await controller.tool_call({ toolName: 'edit', input: { path: 'plan.md' } }, ctx), undefined);
    assert.equal(await controller.tool_call({ toolName: 'write', input: { path: 'plan.md' } }, ctx), undefined);
    assert.equal((await controller.tool_call({ toolName: 'write', input: { path: 'other.md' } }, ctx))?.block, true);
    assert.equal((await controller.before_subagent_spawn({ agent: 'implementer' }, ctx))?.block, true);
    await controller.tool_result({ toolName: 'bash', input: {}, content: [] }, ctx);
    await controller.turn_end({ message: { usage: { input: 200, totalTokens: 200 } } }, ctx);
    await controller.agent_end({ messages: [{ role: 'assistant', stopReason: 'aborted' }] }, ctx);
    assert.equal(await controller.session_stop({}, ctx), undefined);
    await controller.session_shutdown({}, ctx);
    assert.deepEqual(await historical(f), evidence);
    assert.deepEqual(await taskDirectories(), directories);
    assert.deepEqual((await optional(state(f.directory))).execution, execution);
    assert.equal(await optional(reservation(f.directory)), undefined);
  }
});

async function verifyNote(client, id) {
  const { controller, ctx } = client;
  const task = await controller.taskFor(ctx);
  assert.equal(task.refactor.id, id);
  const path = id + '.md';
  const allowed = await controller.tool_call({ toolName: 'write', input: { path } }, ctx);
  assert.notEqual(allowed?.block, true, allowed?.reason);
  await writeFile(join(ctx.cwd, path), `# ${id}\nVerified revision.\n`);
  const result = await controller.fullCheck(task, undefined, ctx);
  assert.equal(result.status, 'PASS', JSON.stringify(result.failures));
  const receipt = await read(result.receipt);
  assert.equal(receipt.receiptScope.kind, 'CHANGED_SCOPE');
  assert.ok(receipt.checks.some(check => check.status === 'PASS' && check.coverage?.paths?.includes(path)));
  await completeMilestone(task, result); // Crash boundary: accepted checkpoint, no next branch entry.
  return result;
}

test('a released rev1 attempt advances a revised campaign to independent T3, never dependent T2', async t => {
  const f = await campaign(t, { start: 'run' });
  await defer(f);
  const evidence = await historical(f);
  await writeFile(join(f.cwd, 'plan.md'), f.plan + milestone('T3'));
  const spec = await planSource(f.cwd, 'plan.md');
  await f.controller.transition(`refactor revise ${spec.planHash} Add independent note`, f.ctx);
  const client = host(f.cwd, f.branch);
  assert.match(await client.prompt(), /Milestone T3/i);
  const active = await read(reservation(f.directory));
  assert.equal(active.id, 'T3');
  assert.notEqual(active.task, f.attempt.id);
  const task = await client.controller.taskFor(client.ctx);
  assert.deepEqual(task.usage, f.attempt.usage);
  assert.equal(task.tokenLimit, 1000);
  const result = await verifyNote(client, 'T3');
  // The accepted independent work is real progress: the unchanged-checkout
  // refusal of T1 becomes a fresh attempt at the new checkpoint, never a human step.
  const retry = host(f.cwd, f.branch);
  assert.match(await retry.prompt(), /Milestone T1/i);
  const reservationRow = await read(reservation(f.directory));
  assert.equal(reservationRow.id, 'T1');
  assert.notEqual(reservationRow.task, f.attempt.id);
  const again = await retry.controller.taskFor(retry.ctx);
  assert.equal(again.baselineHash, (await read(state(f.directory))).checkpoint);
  const unchanged = again && await retry.controller.fullCheck(again, undefined, retry.ctx);
  assert.equal(unchanged.receiptScope.kind, 'UNCHANGED_CHECKOUT');
  await deferMilestone(again, unchanged.failures[0].reason, retry.ctx);
  // One fresh attempt per checkpoint: the next refusal stays NOT VERIFIED.
  assert.match(await host(f.cwd, f.branch).prompt(), /WAITING\s*·\s*NOT VERIFIED/);
  const current = await read(state(f.directory));
  assert.equal(current.revision, 2);
  assert.equal(current.milestones.T1, 'DEFERRED');
  assert.equal(current.retryHistory.T1.length, 1);
  assert.deepEqual(Object.keys(current.results), ['T3']);
  assert.equal(current.results.T3.receiptHash, result.receiptHash);
  assert.equal(current.baseline, f.current.baseline);
  assert.deepEqual(await historical(f), evidence);
});

test('accepted last milestone replays into final verification against the original bytes', async t => {
  const f = await campaign(t, { single: true });
  const result = await verifyNote(f, 'T1');
  const history = await historical(f);
  const client = host(f.cwd, f.branch);
  await client.prompt();
  const final = await client.controller.taskFor(client.ctx);
  assert.equal(final?.refactorFinal, f.directory);
  assert.equal(final.baselineHash, f.current.baseline);
  await client.controller.session_stop({}, client.ctx);
  const current = await read(state(f.directory));
  assert.equal(current.status, 'COMPLETED');
  assert.equal(current.results.T1.receiptHash, result.receiptHash);
  const finalReport = await read(join(f.directory, 'final-receipt.json'));
  assert.equal(finalReport.status, 'PASS');
  assert.equal(finalReport.source, result.source);
  assert.notEqual(finalReport.receipt, result.receipt);
  assert.deepEqual(await historical(f), history);
});

async function suspended(client, f, reason) {
  const evidence = await historical(f);
  const dirs = await taskDirectories();
  const response = await client.prompt();
  assert.match(response, reason);
  assert.doesNotMatch(response, /ENOENT|Continue authorized work using native OMP tools/);
  const { controller, ctx } = client;
  assert.equal((await controller.tool_call({ toolName: 'write', input: { path: 'T1.md' } }, ctx))?.block, true);
  await controller.session_stop({}, ctx);
  await controller.session_shutdown({}, ctx);
  assert.deepEqual(await historical(f), evidence);
  assert.deepEqual(await taskDirectories(), dirs);
  return response;
}

test('missing live reservation without a result or deferral is corruption, not handoff', async t => {
  const f = await campaign(t, { independent: true });
  await rm(reservation(f.directory));
  const response = await suspended(host(f.cwd, f.branch), f, /integrity|inconsistent|corrupt|missing.*reservation|reservation.*missing/i);
  assert.doesNotMatch(response, /retry T1|Milestone T3\./);
  assert.equal(await optional(reservation(f.directory)), undefined);
  assert.deepEqual((await read(state(f.directory))).results, {});
});

test('a live foreign process is not displaced even by the owning OMP session history', async t => {
  const f = await campaign(t, { independent: true });
  await liveOwner(t, f);
  const live = await bytes(reservation(f.directory));
  for (const session of ['stranger', f.ctx.sessionManager.getSessionId()]) {
    await suspended(host(f.cwd, [...f.branch], session), f, /owner|owning|owns|another.*process|another.*session/i);
    assert.equal(await bytes(reservation(f.directory)), live);
  }
});

test('only the owning session resumes the matching reserved task and its dirty working bytes', async t => {
  const f = await campaign(t);
  await f.controller.session_shutdown({}, f.ctx);
  await writeFile(join(f.cwd, 'T1.md'), '# T1\nUnverified in-progress work.\n');
  const before = await bytes(reservation(f.directory));
  await suspended(host(f.cwd, [...f.branch], 'stranger'), f, /owner|owning|owns|another.*session/i);
  assert.equal(await bytes(reservation(f.directory)), before);
  const client = host(f.cwd, f.branch);
  assert.match(await client.prompt(), /Milestone T1/i);
  const task = await client.controller.taskFor(client.ctx);
  assert.equal(task.id, f.attempt.id);
  assert.equal(task.baselineHash, f.attempt.baselineHash);
  assert.deepEqual(task.usage, f.attempt.usage);
  assert.equal((await read(reservation(f.directory))).owner.pid, process.pid);
  assert.equal(await bytes(join(f.cwd, 'T1.md')), '# T1\nUnverified in-progress work.\n');
  await client.controller.session_shutdown({}, client.ctx);
});

test('interrupted restoration refuses third-party bytes without retiring the journal or advancing', async t => {
  const f = await campaign(t, { independent: true });
  await interruptedRestore(f);
  const before = await snapshot(f.cwd);
  const journal = await bytes(state(f.directory));
  const active = await bytes(reservation(f.directory));
  await suspended(host(f.cwd, f.branch), f, /restor|unexpected checkout edit/i);
  assert.deepEqual(await snapshot(f.cwd), before);
  assert.equal(await bytes(state(f.directory)), journal);
  assert.equal(await bytes(reservation(f.directory)), active);
});

test('a changed plan and 240 diverged paths are inventoried, not reconciled or retried', async t => {
  const f = await campaign(t, { independent: true });
  await defer(f);
  for (let i = 1; i < 240; i++)
    await writeFile(join(f.cwd, `external-${String(i).padStart(3, '0')}.txt`), `operator bytes ${i}\n`);
  await writeFile(join(f.cwd, 'plan.md'), f.plan.replace('Clarify T3.md', 'Supersede the approved change'));
  const before = await snapshot(f.cwd);
  const checkpoint = await bytes(state(f.directory));
  const response = await suspended(host(f.cwd, f.branch), f, /plan/i);
  assert.match(response, /checkpoint/i);
  assert.match(response, /external-\d+\.txt/);
  assert.match(response, /\b240\b/); // includes the edited plan
  assert.doesNotMatch(response, /\/deadlion refactor retry T1/);
  assert.deepEqual(await snapshot(f.cwd), before);
  assert.equal(await bytes(state(f.directory)), checkpoint);
  assert.equal(await optional(reservation(f.directory)), undefined);
});

async function legacyReplay(f) {
  // Shape of plan-state.json and task branch entries before durable authority
  // or blocker metadata existed. Keep the real baseline, receipt and budget.
  const file = state(f.directory);
  const current = await read(file);
  const legacyFields = ['path', 'steps', 'text', 'planHash', 'id', 'goal', 'status', 'revision', 'root',
    'execution', 'baseline', 'checkpoint', 'checkpointPath', 'results', 'milestones'];
  await save(file, Object.fromEntries(legacyFields.filter(k => Object.hasOwn(current, k)).map(k => [k, current[k]])));
  const taskFile = join(f.attempt.directory, 'task.json');
  const task = await read(taskFile);
  delete task.refactor.session;
  delete task.refactor.revision;
  await save(taskFile, task);
  return host(f.cwd, [{ type: 'custom', customType: 'deadlion.engineering.task',
    data: { id: task.id, directory: task.directory } }]);
}

test('legacy DEFERRED without blocker metadata requires an explicit retry, never a checkbox', async t => {
  const f = await campaign(t);
  await defer(f);
  const client = await legacyReplay(f);
  const evidence = await historical(f);
  const response = await suspended(client, f, /WAITING\s*·\s*NOT VERIFIED/);
  assert.match(response, /\/deadlion refactor retry T1/);
  assert.equal((await read(state(f.directory))).milestones.T1, 'DEFERRED');
  await client.controller.transition('refactor retry T1', client.ctx);
  assert.equal((await read(state(f.directory))).milestones.T1, 'READY');
  assert.equal(await optional(reservation(f.directory)), undefined);
  await client.controller.transition('refactor run', client.ctx);
  assert.match(await client.prompt(), /Milestone T1/i);
  assert.notEqual((await read(reservation(f.directory))).task, f.attempt.id);
  assert.deepEqual(await historical(f), evidence);
});

for (const start of ['legacy', 'manual']) {
  test(`${start} released milestone cannot authorize a ready sibling without explicit run`, async t => {
    const f = await campaign(t, { start, independent: true });
    await defer(f);
    const client = start === 'legacy' ? await legacyReplay(f) : host(f.cwd, f.branch);
    const evidence = await historical(f);
    await suspended(client, f, /\/deadlion refactor run/);
    assert.equal(await optional(reservation(f.directory)), undefined);
    await client.controller.transition('refactor run', client.ctx);
    assert.match(await client.prompt(), /Milestone T3/i);
    assert.equal((await read(reservation(f.directory))).id, 'T3');
    assert.deepEqual(await historical(f), evidence);
    await client.controller.session_shutdown({}, client.ctx);
  });
}

test('registered defer changes the selection before any further prompt, stop, or tool result', async t => {
  const f = await campaign(t);
  await f.controller.session_shutdown({}, f.ctx);
  const client = connected(f);
  const initial = await client.call('before_agent_start', { prompt: 'Continue' });
  assert.match(initial.message.content, /Milestone T1/);
  const failed = await client.verify('verify');
  assert.notEqual(failed.status, 'PASS');
  assert.ok(failed.failures.length);
  const deferred = await client.verify('defer');
  assert.match(deferred.next, /WAITING\s*·\s*NOT VERIFIED/);
  assert.ok(deferred.next.includes(f.current.id));
  assert.doesNotMatch(deferred.next, /\/deadlion refactor retry/);
  assert.equal(await optional(reservation(f.directory)), undefined);
  const evidence = await historical(f);
  const dirs = await taskDirectories();
  for (const attached of [client, connected(f)]) {
    await attached.call('tool_result', { toolName: 'write', input: { path: 'T1.md' },
      details: { diagnostics: { errored: true, messages: ['late result from prior turn'] } } });
    assert.deepEqual((await historical(f)).entries, evidence.entries);
    assert.equal(await attached.call('session_stop'), undefined);
    assert.equal((await historical(f)).written, evidence.written, 'stop must not persist the historical attempt');
    const status = await attached.command('status');
    assert.match(status, /WAITING\s*·\s*NOT VERIFIED/);
    assert.ok(status.includes(f.current.id));
    assert.doesNotMatch(status, /\/deadlion refactor retry/);
    assert.equal((await attached.call('tool_call', { toolName: 'write', input: { path: 'T1.md' } }))?.block, true);
    assert.match(await attached.command('refactor recover'), /no.*reservation/i);
    await attached.command('stop');
    await attached.call('session_shutdown');
    assert.deepEqual(await historical(f), evidence);
    assert.deepEqual(await taskDirectories(), dirs);
  }
});

test('only a matching reserved legacy autonomous session authorizes subsequent handoff', async t => {
  const f = await campaign(t, { independent: true });
  const client = await legacyReplay(f);
  assert.match(await client.prompt(), /Milestone T1/);
  const attempt = await client.controller.taskFor(client.ctx);
  assert.equal(attempt.id, f.attempt.id);
  await defer({ ...f, ...client, attempt });
  const evidence = await historical(f);
  const stranger = host(f.cwd, [...client.branch], 'stranger');
  await suspended(stranger, f, /session|owner|\/deadlion refactor run/i);
  assert.equal(await optional(reservation(f.directory)), undefined);
  assert.match(await host(f.cwd, client.branch).prompt(), /Milestone T3/i);
  assert.deepEqual(await historical(f), evidence);
});

async function scenario(t, { moved = false, mode = 'tui', corrupt = false, refactor, pending } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dl-input-'));
  const cwd = join(root, 'checkout');
  const directory = join(root, 'old');
  await Promise.all([mkdir(cwd), mkdir(directory)]);
  const prevHome = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = root;
  let shutdown;
  t.after(async () => {
    await shutdown?.();
    if (prevHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevHome;
    await rm(root, { recursive: true, force: true });
  });
  const old = { id: 'old', directory, cwd: moved ? join(root, 'previous') : cwd, state: 'INCOMPLETE',
    policy: { seconds: 1 },
    deadline: 1, analysisMs: 10000, refactor: refactor ? { directory: root } : null,
    last: { reason: 'wall-clock budget exhausted' } };
  if (pending) Object.assign(old, { state: 'AWAITING_APPROVAL', policy: {}, mode: 'Standard', deadline: null,
    analysisMs: null, baselineHash: 'original', executionVersion: 1 });
  const file = join(directory, 'task.json');
  await writeFile(file, JSON.stringify(old));
  const branch = [{ type: 'custom', customType: 'deadlion.engineering.task', data: { id: corrupt ? 'wrong' : old.id, directory } }];
  const hooks = {}, state = { confirmations: 0, aborts: 0, widgets: [], draft: '' };
  performance({ on(name, fn) { hooks[name] = fn; },
    appendEntry(customType, data) { branch.push({ type: 'custom', customType, data }); } });
  const ctx = { mode, cwd, sessionManager: { getSessionId: () => root, getBranch: () => branch },
    abort() { state.aborts++; }, ui: { notify() {}, setWidget(_, rows) { state.widgets.push(rows?.join(' ')); },
      confirm() { state.confirmations++; assert.fail('Deadlion must not open a confirmation'); }, getEditorText() { return state.draft; },
      setEditorText(text) { state.draft = text; } } };
  const prompt = 'Continue the review';
  shutdown = () => hooks.session_shutdown({}, ctx);
  const result = await hooks.before_agent_start({ prompt }, ctx);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  if (!pending) assert.deepEqual(saved, old, 'never renew or rewrite an expired or unavailable task');
  return { state, result, branch, prompt, saved };
}

test('an explicit exhausted budget pauses without a confirmation and retains the draft', async t => {
  const { state, branch, prompt } = await scenario(t);
  assert.equal(state.aborts, 1);
  assert.equal(branch.length, 1);
  assert.equal(state.draft, prompt);
  assert.match(state.widgets.at(-1), /budget exhausted/i);
});

for (const options of [{ mode: 'print', corrupt: true }, { moved: true }, { moved: true, refactor: true }])
  test(`unavailable verification leaves native OMP work available: ${JSON.stringify(options)}`, async t => {
    const { state, branch, result } = await scenario(t, options);
    assert.equal(state.confirmations, 0);
    assert.equal(state.aborts, 0);
    assert.equal(branch.length, 1);
    assert.match(result.message.content, /Continue authorized work/);
  });

test('legacy approval waits resume with the original task and baseline', async t => {
  const { state, saved } = await scenario(t, { pending: true });
  assert.equal(state.aborts, 0);
  assert.equal(saved.id, 'old');
  assert.equal(saved.baselineHash, 'original');
  assert.equal(saved.state, 'IMPLEMENTATION');
});

test('legacy verifier drift permits the next prompt in the same OMP session', async () => {
  const task = { cwd: '/checkout', state: 'BLOCKED', last: { reason: 'verification inputs, analyzer installation or Core changed' } };
  const ctx = { mode: 'tui', cwd: task.cwd, ui: { confirm() { assert.fail('continuing should need no confirmation'); } } };
  const input = await resolveTaskInput(task, ctx, undefined, true, new Set(['BLOCKED']));
  assert.equal(input.selection, 'continue');
});

async function repository(t) {
  const root = await mkdtemp(join(tmpdir(), 'dl-moved-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=fixture', '-c', 'user.email=fixture@test', ...args],
    { encoding: 'utf8' }).trim();
  git('init', '-q');
  await writeFile(join(root, 'module.py'), 'answer = 42\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  return { root, git, task: { root, base: git('rev-parse', 'HEAD'), last: { paths: ['module.py'] } } };
}

test('an unchanged checkout keeps the recorded task', async t => {
  const { task } = await repository(t);
  assert.deepEqual(await movedCheckout(task), { revision: task.base, external: [] });
});

test('an unrelated commit moves the checkout out of the task scope', async t => {
  const { root, git, task } = await repository(t);
  await writeFile(join(root, 'pulled.md'), 'upstream\n');
  git('add', 'pulled.md');
  git('commit', '-qm', 'external');
  const moved = await movedCheckout(task);
  assert.equal(moved.revision, git('rev-parse', 'HEAD'));
  assert.deepEqual(moved.external, ['pulled.md']);
});

test('committing previously verified bytes keeps the original mission', async t => {
  const { root, git, task } = await repository(t);
  await writeFile(join(root, 'module.py'), 'answer = 43\n');
  task.lastVerifiedBytes = checkoutBytes(await snapshot(root));
  git('add', 'module.py');
  git('commit', '-qm', 'task work');
  assert.deepEqual(await movedCheckout(task), { revision: git('rev-parse', 'HEAD'), external: [] });
  await writeFile(join(root, 'module.py'), 'answer = 99\n');
  git('add', 'module.py');
  git('commit', '-qm', 'foreign change to same path');
  assert.deepEqual((await movedCheckout(task)).external, ['module.py']);
});

test("verified commits retain the original mission across later dirty changes", async t => {
  const {root,git,task} = await repository(t);
  const directory = await mkdtemp(join(tmpdir(),"dl-provenance-"));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  Object.assign(task,{id:"mission",directory,cwd:root,baselineHash:"initial",policy:{},
    checkoutBranch:git("symbolic-ref","HEAD")});
  async function commitVerified(value) {
    await writeFile(join(root,"module.py"),value);
    const tree = await snapshot(root);
    const report = {task:task.id,baselineHash:task.baselineHash,policy:task.policy,
      status:"PASS",source:digest(JSON.stringify(tree)),verifiedBytes:checkoutBytes(tree)};
    const receipt = join(directory,"gate-"+report.source+".json");
    await save(receipt,report);
    task.lastVerifiedBytes = report.verifiedBytes;
    task.last = {...report,receipt,receiptHash:digest(JSON.stringify(report))};
    git("add","module.py"); git("commit","-qm","verified stage");
    assert.equal(await observeVerifiedCommit(task),true);
  }
  await commitVerified("answer = 43\n");
  await commitVerified("answer = 44\n");
  await writeFile(join(root,"module.py"),"answer = 45\n");
  assert.deepEqual(await movedCheckout(task),{revision:git("rev-parse","HEAD"),external:[]});
  assert.equal(task.commitProvenance.length,2);
  assert.equal(task.baselineHash,"initial");
  const saved = JSON.parse(await readFile(join(directory,"task.json"),"utf8"));
  assert.equal(saved.commitProvenance.length,2);
  git("add","module.py"); git("commit","-qm","external edit on same path");
  assert.deepEqual((await movedCheckout(task)).external,["module.py"]);
  git("checkout","-qb","new-branch");
  assert.deepEqual((await movedCheckout(task)).external,["<checkout branch changed>"]);
});


test("checkout conflict leaves editor and conversation usable without approving mutations", async t=>{
  const {root,git,task:initial}=await repository(t);
  const directory=await mkdtemp(join(tmpdir(),"dl-conflict-chat-"));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const task={...initial,id:"conflicted",directory,cwd:root,state:"INCOMPLETE",policy:{},
    baselineHash:"original",executionVersion:1,receipts:[],checkoutBranch:git("symbolic-ref","HEAD")};
  const file=join(directory,"task.json");
  await save(file,task);
  const before=await readFile(file,"utf8");
  await writeFile(join(root,"module.py"),"answer = 43\n");
  git("add",".");git("commit","-qm","unverified agent commit");
  const hooks={},branch=[{type:"custom",customType:"deadlion.engineering.task",data:{directory,id:task.id}}];
  const ui={notify(){},setWidget(){},setEditorText(){assert.fail("must not rewrite editor")},getEditorText(){return "user draft"}};
  performance({on(name,fn){hooks[name]=fn},appendEntry(customType,data){branch.push({type:"custom",customType,data})}});
  const ctx={cwd:root,mode:"tui",agent:{kind:"main"},ui,
    sessionManager:{getSessionId:()=>directory,getBranch:()=>branch},
    abort(){assert.fail("must not abort chat")}};
  for(const prompt of ["Explain the problem","Show me the current status","What do we do next?"]){
    const response=await hooks.before_agent_start({prompt},ctx);
    assert.match(response.message.content,/Conversation and read-only inspection/);
    assert.equal(await hooks.tool_call({toolName:"read",input:{path:"module.py"}},ctx),undefined);
    for(const toolName of ["write","edit","bash","eval","deadlion_verify","task"])
      assert.equal((await hooks.tool_call({toolName,input:{}},ctx)).block,true);
    assert.equal((await hooks.before_subagent_spawn({agent:"implementer"},ctx)).block,true);
    await hooks.turn_end({message:{usage:{input:1}}},ctx);
    await hooks.agent_end({messages:[{role:"assistant",stopReason:"stop"}]},ctx);
    assert.equal(await hooks.session_stop({},ctx),undefined);
    assert.equal(await readFile(file,"utf8"),before);
  }
  await hooks.session_shutdown({},ctx);
  assert.equal(await readFile(file,"utf8"),before);
});

test("explicit checkout review is durable and does not approve later movement",async t=>{
  const {root,git,task}=await repository(t);
  const directory=await mkdtemp(join(tmpdir(),"dl-reviewed-head-"));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  Object.assign(task,{id:"mission",directory,cwd:root,baselineHash:"original",
    checkoutBranch:git("symbolic-ref","HEAD")});
  await writeFile(join(root,"module.py"),"answer = 43\n");
  git("add",".");git("commit","-qm","first unverified commit");
  assert.ok((await movedCheckout(task)).external.length);
  const reviewed=await acknowledgeCheckout(task);
  assert.equal(reviewed.revision,git("rev-parse","HEAD"));
  const restored=JSON.parse(await readFile(join(directory,"task.json"),"utf8"));
  assert.equal(restored.baselineHash,"original");
  assert.equal(restored.base,task.base);
  assert.deepEqual((await movedCheckout(restored)).external,[]);
  await writeFile(join(root,"module.py"),"answer = 44\n");
  git("add",".");git("commit","-qm","later unreviewed commit");
  assert.ok((await movedCheckout(restored)).external.length);
  git("checkout","-qb","other-branch",reviewed.revision);
  assert.ok((await movedCheckout(restored)).external.length);
});

test('the owning session may rebase a live attempt onto a revised plan without losing its bytes', async t => {
  const f = await campaign(t);
  const active = await read(reservation(f.directory));
  assert.equal(active.id, 'T1');
  const boundTask = await read(join(f.attempt.directory, 'task.json'));
  boundTask.policy.campaignGrant = 'stale-grant';
  boundTask.policy.campaignBindings = 'stale-bindings';
  await save(join(f.attempt.directory, 'task.json'), boundTask);
  const revised = f.plan.replace('Verify: Check its heading', 'Verify: Read the approved note');
  await writeFile(join(f.cwd, 'T1.md'), '# T1\ncandidate bytes\n');
  await writeFile(join(f.cwd, 'plan.md'), revised);
  const spec = await planSource(f.cwd, 'plan.md');
  const workspace = { directory: f.directory, root: f.cwd };
  const stranger = { ...f.ctx, sessionManager: { ...f.ctx.sessionManager, getSessionId: () => 'foreign-session' } };
  await assert.rejects(revisePlan(workspace, `${spec.planHash} fix T1`, stranger), /owning OMP session/);
  assert.equal((await read(reservation(f.directory))).id, 'T1');
  const note = await revisePlan(workspace, `${spec.planHash} fix T1`, f.ctx);
  assert.match(note, /continued the live attempt T1/);
  const reservationNow = await read(reservation(f.directory));
  assert.equal(reservationNow.id, 'T1');
  assert.equal(reservationNow.task, f.attempt.id);
  const current = await read(state(f.directory));
  assert.equal(current.revision, 2);
  assert.equal(current.checkpoint, reservationNow.checkpoint);
  assert.equal(current.steps.T1.verify, 'Read the approved note');
  assert.equal(current.retired?.[f.attempt.id], undefined);
  const checkout = await snapshot(f.cwd);
  assert.equal(checkout.files['T1.md'][1][1], digest(Buffer.from('# T1\ncandidate bytes\n')));
  assert.notEqual(current.checkpoint, digest(JSON.stringify(checkout)));
  const task = await read(join(f.attempt.directory, 'task.json'));
  assert.equal(task.policy.campaignGrant, undefined);
  assert.equal(task.policy.campaignBindings, undefined);
  assert.equal(task.baselineHash, current.checkpoint);
  assert.equal(task.refactor.step.verify, 'Read the approved note');
  assert.equal(task.refactor.planHash, current.planHash);
  assert.equal(task.refactor.revision, current.revision);
  assert.match(await f.prompt('Continue the corrected plan.'), /Milestone T1/);
  assert.equal((await read(reservation(f.directory))).task, f.attempt.id);
});

test('a revised declaration requeues the deferred milestone instead of waiting on a stale refusal', async t => {
  const f = await campaign(t);
  await defer(f);
  assert.equal((await read(state(f.directory))).milestones.T1, 'DEFERRED');
  await writeFile(join(f.cwd, 'plan.md'), f.plan.replace('Verify: Check its heading', 'Verify: Read the approved note'));
  const spec = await planSource(f.cwd, 'plan.md');
  const note = await revisePlan({ directory: f.directory, root: f.cwd }, `${spec.planHash} fix T1`, f.ctx);
  assert.match(note, /Requeued T1/);
  const current = await read(state(f.directory));
  assert.equal(current.milestones.T1, 'READY');
  assert.equal(current.blockers?.T1, undefined);
  assert.match(await f.prompt('Continue the corrected plan.'), /Milestone T1/);
  const fresh = await f.controller.taskFor(f.ctx);
  assert.notEqual(fresh.id, f.attempt.id);
  assert.equal(fresh.refactor.step.verify, 'Read the approved note');
});

test('an interrupted revision write heals from the verified snapshot chain', async t => {
  const f = await campaign(t);
  await defer(f);
  const before = await readFile(state(f.directory));
  await writeFile(join(f.cwd, 'plan.md'), f.plan.replace('Verify: Check its heading', 'Verify: Read the approved note'));
  const spec = await planSource(f.cwd, 'plan.md');
  await revisePlan({ directory: f.directory, root: f.cwd }, `${spec.planHash} fix T1`, f.ctx);
  assert.equal((await read(state(f.directory))).revision, 2);
  await writeFile(state(f.directory), before); // the state pointer was lost
  const note = await revisePlan({ directory: f.directory, root: f.cwd }, `${spec.planHash} heal`, f.ctx);
  assert.match(note, /revision 2 is current/);
  const healed = await read(state(f.directory));
  assert.equal(healed.revision, 2);
  assert.equal(healed.steps.T1.verify, 'Read the approved note');
  assert.equal(healed.milestones.T1, 'READY');
  await assert.rejects(read(join(f.directory, 'plans/3.json')), { code: 'ENOENT' });
});

test('a waiting campaign reaches native replan and reconcile instead of the status banner', async t => {
  const f = await campaign(t);
  await defer(f);
  const client = host(f.cwd, f.branch);
  const reconciled = await client.verify('reconcile', {});
  assert.equal(reconciled.state, undefined);
  await writeFile(join(f.cwd, 'plan.md'), f.plan.replace('Verify: Check its heading', 'Verify: Read the approved note'));
  const replanned = await client.verify('replan', { path: 'plan.md', reason: 'fix T1 declaration' });
  assert.equal(replanned.state, undefined);
  assert.match(replanned.next, /T1/);
});

test('a deferred milestone can be restarted manually by the owning session', async t => {
  const f = await campaign(t);
  await defer(f);
  assert.equal((await read(state(f.directory))).milestones.T1, 'DEFERRED');
  const selected = await selectManualMilestone(f.ctx, 'T1');
  assert.equal(selected.milestone, 'T1');
  assert.equal((await read(state(f.directory))).milestones.T1, 'READY');
  assert.equal(await optional(reservation(f.directory)), undefined);
  assert.match(await f.prompt('Continue the re-armed milestone.'), /Milestone T1/);
  const task = await f.controller.taskFor(f.ctx);
  assert.notEqual(task.id, f.attempt.id);
  assert.equal(task.refactor.step.id, 'T1');
});

test('a dead owning process lets the restarted session rebase its live attempt', async t => {
  const f = await campaign(t);
  const file = reservation(f.directory), active = await read(file);
  await save(file, { ...active, session: 'session-before-restart', owner: { pid: 999999, start: 'dead', boot: 'old' } });
  await writeFile(join(f.cwd, 'plan.md'), f.plan.replace('Verify: Check its heading', 'Verify: Read the approved note'));
  const spec = await planSource(f.cwd, 'plan.md');
  const note = await revisePlan({ directory: f.directory, root: f.cwd }, `${spec.planHash} continue after restart`, f.ctx);
  assert.match(note, /continued the live attempt T1/);
  const now = await read(file);
  assert.equal(now.session, f.ctx.sessionManager.getSessionId());
  assert.equal(now.owner.pid, process.pid);
  assert.equal((await read(state(f.directory))).selection.session, now.session);
  assert.equal((await read(join(f.attempt.directory, 'task.json'))).refactor.step.verify, 'Read the approved note');
});

test('a dead owner is revised even when the tool context carries no session id', async t => {
  const f = await campaign(t);
  const file = reservation(f.directory), active = await read(file);
  await save(file, { ...active, session: 'session-before-restart', owner: { pid: 999999, start: 'dead', boot: 'old' } });
  await writeFile(join(f.cwd, 'plan.md'), f.plan.replace('Verify: Check its heading', 'Verify: Read the approved note'));
  const spec = await planSource(f.cwd, 'plan.md');
  const note = await revisePlan({ directory: f.directory, root: f.cwd }, `${spec.planHash} no tool session`, { cwd: f.cwd });
  assert.match(note, /continued the live attempt T1/);
  const now = await read(file);
  assert.equal(now.session, 'session-before-restart');
  assert.equal(now.owner.pid, 999999);
  assert.equal(now.checkpoint, (await read(state(f.directory))).checkpoint);
  assert.equal((await read(join(f.attempt.directory, 'task.json'))).refactor.step.verify, 'Read the approved note');
  assert.match(await f.prompt('Continue after the restarted revision.'), /Milestone T1/);
  assert.equal((await read(file)).session, f.ctx.sessionManager.getSessionId());
});
