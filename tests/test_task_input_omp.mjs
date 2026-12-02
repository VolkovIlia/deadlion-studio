import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import performance from '../plugins/deadlion/omp/performance.mjs';
import { digest, save, snapshot } from '../plugins/deadlion/omp/evidence.mjs';
import { acknowledgeCheckout, checkoutBytes, movedCheckout, observeVerifiedCommit, resolveTaskInput } from '../plugins/deadlion/omp/task-input.mjs';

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
