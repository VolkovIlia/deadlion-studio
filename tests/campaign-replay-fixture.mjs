import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import performance, { EngineeringSession, registerPerformance } from '../plugins/deadlion/omp/performance.mjs';
import { digest, read, save, stateHome } from '../plugins/deadlion/omp/evidence.mjs';
import { activeRefactor } from '../plugins/deadlion/omp/refactor.mjs';
import { deferMilestone, optional, reservation, state } from '../plugins/deadlion/omp/refactor-state.mjs';
import { registerVerifier } from '../plugins/deadlion/omp/task-verification.mjs';

export function milestone(id, depends = '—') {
  return `### ${id}: Update ${id}.md\nFiles: ${id}.md\nChange: Clarify ${id}.md\n` +
    `Test: Read the approved note\nVerify: Check its heading\nDepends: ${depends}\n- [x] done\n\n`;
}

async function workspace(t, plan, { policy, ignoredPlan }) {
  const scratch = await mkdtemp(join(tmpdir(), 'dl-replay-'));
  const cwd = join(scratch, 'repo');
  const env = { HOME: join(scratch, 'home'), PI_CODING_AGENT_DIR: join(scratch, 'agent'), PI_CONFIG_DIR: join(scratch, '.omp'),
    XDG_STATE_HOME: join(scratch, 'state'), DL_ENGINEERING_POLICY: join(scratch, 'policy.json'),
    DL_VERDICT_FILE: join(scratch, 'verdict.json') };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(scratch, { recursive: true, force: true });
  });
  await Promise.all([cwd, env.HOME, env.PI_CODING_AGENT_DIR].map(dir => mkdir(dir)));
  const notes = ['T1.md', 'T2.md', 'T3.md'];
  const checks = notes.map(path => ({ name: 'check ' + path, type: 'artifact', scope: [path],
    requirement: 'Note must start with its milestone heading.', argv: ['python3', '-I', '-c',
      `from pathlib import Path; assert Path('${path}').read_text().splitlines()[0] == '# ${path.slice(0, 2)}'`] }));
  await writeFile(env.DL_ENGINEERING_POLICY, JSON.stringify({ checks, isolatedCheckout: cwd, tokens: 1000, ...policy }));
  const git = (...args) => execFileSync('git', ['-C', cwd, ...args]);
  git('init', '-q');
  for (const path of notes) await writeFile(join(cwd, path), '# ' + path.slice(0, 2) + '\n');
  await writeFile(join(cwd, 'plan.md'), plan);
  if (ignoredPlan) await writeFile(join(cwd, '.gitignore'), 'plan.md\n');
  git('add', '.');
  git('-c', 'user.name=fixture', '-c', 'user.email=fixture@test', 'commit', '-qm', 'base');
  return cwd;
}

export function host(cwd, branch = [], session = cwd) {
  const ctx = { cwd, agent: { kind: 'main', id: session }, mode: 'print', abort() { assert.fail('unexpected abort'); },
    sessionManager: { getBranch: () => branch, getSessionId: () => session } };
  const transport = adapter({ ctx, branch });
  const controller = new EngineeringSession(transport.pi);
  registerVerifier(transport.pi, controller);
  async function prompt(text = 'Continue') {
    const response = await controller.before_agent_start({ prompt: text }, ctx);
    return response.message.content;
  }
  return { controller, ctx, branch, prompt, verify: transport.verify };
}

export async function campaign(t, options = {}) {
  const plan = options.plan ?? ('Status: active\n\n' + milestone('T1') + (options.single ? '' : milestone('T2', 'T1')) +
    (options.independent ? milestone('T3') : ''));
  const cwd = await workspace(t, plan, options);
  const client = host(cwd);
  const { controller, ctx, prompt } = client;
  if (options.start === 'manual' || options.start === 'run') {
    await controller.transition('refactor start plan.md', ctx);
    await controller.transition(options.start === 'run' ? 'refactor run' : 'refactor begin T1', ctx);
    assert.match(await prompt('Implement the note change.'), /Milestone T1/);
  } else {
    await prompt('Implement the note changes.');
    assert.match((await client.verify('campaign', { path: 'plan.md' })).next, /Milestone T1/);
  }
  const attempt = await controller.taskFor(ctx);
  await controller.turn_end({ message: { usage: { input: 13, output: 7, totalTokens: 20 } } }, ctx);
  const { directory, current } = await activeRefactor(cwd);
  return { ...client, attempt, cwd, directory, current, plan };
}

export async function defer(f) {
  const failure = await f.controller.fullCheck(f.attempt, undefined, f.ctx);
  assert.notEqual(failure.status, 'PASS');
  assert.ok(failure.failures.length);
  await deferMilestone(f.attempt, failure.failures[0].reason, f.ctx);
  assert.equal(await optional(reservation(f.directory)), undefined);
  return failure;
}

export const bytes = path => readFile(path, 'utf8');

export async function historical(f) {
  const { attempt, directory } = f;
  const global = await read(join(directory, 'global.json'));
  const { receipts } = await read(join(attempt.directory, 'task.json'));
  const files = [join(attempt.directory, 'task.json'), join(attempt.directory, 'baseline.json'),
    ...receipts, join(directory, 'global.json'), join(global.baselineTask, 'baseline.json'), global.receipt];
  const records = Object.fromEntries(await Promise.all(files.map(async file => [file, await bytes(file)])));
  const info = await stat(files[0], { bigint: true });
  return { records, inode: info.ino, written: info.mtimeNs, entries: (await readdir(attempt.directory)).sort() };
}

export const taskDirectories = async () => (await readdir(stateHome())).filter(id => /^[0-9a-f-]{36}$/.test(id)).sort();

// Materialize the state at the real durability boundary: candidate bundle and
// journal persisted, interruption before the checkpoint restoration commits.
export async function interruptedRestore(f) {
  const active = await read(reservation(f.directory));
  const before = await read(state(f.directory));
  await writeFile(join(f.cwd, 'T1.md'), 'candidate without its heading\n');
  await defer(f);
  const after = await read(state(f.directory));
  const { record, task: taskId, ...blocker } = after.blockers.T1;
  const { reason, receipt } = await read(join(f.directory, record));
  const bundle = after.candidates.T1.at(-1);
  const manifest = await read(join(bundle, 'manifest.json'));
  const pendingRestore = { record, reason, receipt, execution: after.execution, blocker, token: randomUUID(),
    task: taskId, milestone: 'T1', bundle, checkpoint: before.checkpoint, source: digest(JSON.stringify(manifest.candidate)) };
  await save(state(f.directory), { ...before, candidates: after.candidates, pendingRestore });
  await save(reservation(f.directory), active);
  await rm(join(f.directory, record));
  await writeFile(join(f.cwd, 'T1.md'), 'a third party edited this during restoration\n');
}

export async function liveOwner(t, f) {
  await f.controller.session_shutdown({}, f.ctx);
  const module = new URL('../plugins/deadlion/omp/refactor-state.mjs', import.meta.url).href;
  const script = `import { activateMilestone } from ${JSON.stringify(module)};
    import { readFile } from 'node:fs/promises';
    const task = JSON.parse(await readFile(process.argv[1], 'utf8'));
    await activateMilestone({cwd: task.cwd, sessionManager:{getSessionId:()=>process.argv[2]}}, task);
    process.send('active'); process.disconnect(); process.stdin.resume();`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script,
    join(f.attempt.directory, 'task.json'), f.ctx.sessionManager.getSessionId()],
  { stdio: ['pipe', 'ignore', 'inherit', 'ipc'] });
  const closed = once(child, 'close');
  t.after(async () => { child.stdin.end(); await closed; });
  const [ready] = await Promise.race([once(child, 'message'), closed]);
  assert.equal(ready, 'active');
  assert.equal((await read(reservation(f.directory))).owner.pid, child.pid);
}

function adapter(f) {
  let verifier, slash;
  const hooks = {}, messages = [];
  const schema = () => ({ optional: () => ({}) });
  const pi = { zod: { object: schema, enum: schema, string: schema }, on(name, fn) { hooks[name] = fn; },
    registerTool(spec) { if (spec.name === 'deadlion_verify') verifier = spec; },
    registerCommand(name, spec) { if (name === 'deadlion') slash = spec.handler; },
    appendEntry(customType, data) { f.branch.push({ type: 'custom', customType, data }); } };
  // Only host registration and presentation are stand-ins; the actual
  // extension owns verification, receipt creation and every lifecycle hook.
  const ctx = { ...f.ctx, ui: { notify(text) { messages.push(text); } } };
  const call = (name, event = {}) => hooks[name]?.(event, ctx);
  async function command(name) { messages.length = 0; await slash(name, ctx); return messages.join('\n'); }
  async function verify(action, args) {
    const result = await verifier.execute('call', { action, ...args }, undefined, undefined, ctx);
    return JSON.parse(result.content[0].text);
  }
  return { pi, call, command, verify };
}

export function connected(f, { native = false } = {}) {
  const transport = adapter(f);
  if (native) performance(transport.pi);
  else registerPerformance(transport.pi, { toolDriven:false });
  return transport;
}
