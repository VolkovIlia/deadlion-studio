import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { changes, digest, read, save, snapshot } from "../plugins/deadlion/omp/evidence.mjs";
import { reconsiderDeferred, reconsiderDeferredLocked } from "../plugins/deadlion/omp/deferred-inputs.mjs";
import { receiptFor } from "../plugins/deadlion/omp/gate-receipt.mjs";
import { state, withCampaignLock } from "../plugins/deadlion/omp/refactor-state.mjs";

const file = "test_export.py", sibling = "test_other.py", impl = "export.py";
const reason = file + ": revision must only add new test definitions";
const hash = value => digest(JSON.stringify(value));
const step = (id, scope, depends) => ({ id, scope, depends });
const plans = [{ T11: step("T11", [impl], []), T13: step("T13", [file, sibling, impl], ["T11"]) }];
plans.push({ ...plans[0], T13: { ...plans[0].T13, depends: ["T11", "T117"] }, T117: step("T117", [file,sibling], ["T11"]) });

async function gate(f, id, revision, before, after, failure) {
  const uuid = randomUUID(), directory = join(f.home, uuid);
  const task = { id: uuid, directory, root: f.root, policy: {}, tools: {}, baselineHash: hash(before),
    refactor: { id, campaign: f.campaign, directory: f.dir, step: plans[revision-1][id], revision, planHash:hash(plans[revision-1]) } };
  await save(join(directory, "baseline.json"), before);
  const checks = [{ name: "plan: verify", executed: true, status: failure ? "NOT VERIFIED" : "PASS", reason: failure }];
  const paths = changes(before, after), source = hash(after);
  task.last = await receiptFor(task, checks, paths.map(path => ({path})), source, source, Date.now(), undefined, source, true);
  await save(join(directory, "task.json"), task);
  if (!failure) await save(join(f.dir, `checkpoint-${id}.json`), after);
  return task;
}

function result(task) {
  const {receipt,receiptHash,source,paths} = task.last;
  return {task:task.id, receipt,receiptHash,source,paths};
}

async function defer(f, task) {
  const record = `deferrals/${randomUUID()}.json`;
  f.current.blockers.T13 = { record, task: task.id, inputs: {}, tools: {} };
  f.current.retired[task.id] = "T13";
  f.current.milestones.T13 = "DEFERRED";
  await save(join(f.dir, record), {milestone:"T13", task:task.id, checkpoint:task.baselineHash,
    receipt:task.last.receipt, reason, inputs:{}, tools:{}});
  await save(state(f.dir), f.current);
}

async function fixture(t, {childPath = file, metadataOnly = false} = {}) {
  const home = await mkdtemp("/var/tmp/deadlion-wake-");
  t.after(() => rm(home,{recursive:true,force:true}));
  const root = join(home,"checkout"), dir = join(home,"refactoring",digest(root));
  const f = {home, root, dir, campaign: randomUUID()};
  await mkdir(root);
  for (const [i, steps] of plans.entries()) await save(join(dir,"plans",(i+1)+".json"), {steps,planHash:hash(steps)});
  await writeFile(join(root,file), "original test");
  const initial = await snapshot(root);
  await writeFile(join(root,impl),"prior implementation");
  const prior = await snapshot(root), first = await gate(f,"T11",1,initial,prior);
  await writeFile(join(root,file), "failed candidate");
  f.failed = await gate(f,"T13",1,prior,await snapshot(root),reason);
  await writeFile(join(root,file), "original test");
  if (metadataOnly) await chmod(join(root,childPath),0o755);
  else await writeFile(join(root,childPath), "accepted prerequisite");
  const accepted = await snapshot(root);
  f.child = await gate(f,"T117",2,prior,accepted);
  // The campaign has moved on; the current checkpoint is not the child's result.
  await writeFile(join(root,impl),"later implementation");
  f.tree = await snapshot(root);
  f.current = { root, id:f.campaign, revision:2, steps:plans[1], planHash:hash(plans[1]), status:"ACTIVE", checkpoint:hash(f.tree),
    results:{T11:result(first), T117:result(f.child)}, blockers:{}, retired:{}, milestones:{} };
  await defer(f, f.failed);
  return f;
}

async function advance(f) {
  await withCampaignLock(f.dir, async () => reconsiderDeferredLocked(await read(state(f.dir)), f.dir, f.root,
    undefined, f.tree, {acceptedPrerequisites:true}));
  return (await read(state(f.dir))).milestones.T13;
}

test("only owner advance wakes the deferred parent once, never reusing a previous repair on a new failure", async t => {
  const f = await fixture(t);
  await reconsiderDeferred(f.dir,f.root);
  assert.equal((await read(state(f.dir))).milestones.T13,"DEFERRED");
  assert.equal(await advance(f),"READY");
  await advance(f);
  const audits = await readdir(join(f.dir,"reactivations"));
  assert.equal(audits.length,1);
  const {changed} = await read(join(f.dir,"reactivations",audits[0]));
  assert.equal(changed[0].deferred,f.current.blockers.T13.record);
  assert.deepEqual(changed[0].paths,[file]);
  assert.equal(changed[0].prerequisite,"T117");
  assert.equal(changed[0].receiptHash,f.child.last.receiptHash);
  f.current = await read(state(f.dir));
  assert.equal(f.current.results.T13,undefined);
  await writeFile(join(f.root,file),"new failed candidate");
  const next = await gate(f,"T13",2,f.tree,await snapshot(f.root),reason);
  await writeFile(join(f.root,file),"accepted prerequisite");
  await defer(f,next);
  assert.equal(await advance(f),"DEFERRED");
  assert.deepEqual(await readdir(join(f.dir,"reactivations")),audits);
});

test("a prerequisite changing another path in the same deferred scope cannot wake the parent", async t => {
  const f = await fixture(t, {childPath:sibling});
  assert.equal(await advance(f),"DEFERRED");
});

test("mode-only changes to the refused file do not repair its bytes", async t => {
  const f = await fixture(t,{metadataOnly:true});
  assert.deepEqual(f.current.results.T117.paths,[file]);
  assert.equal(await advance(f),"DEFERRED");
});

test("a genuine older PASS from the same prerequisite task cannot stand in for its latest gate", async t => {
  const f = await fixture(t);
  const task = f.child, prior = task.last;
  task.last = await receiptFor(task, [{name:"plan: verify",status:"PASS",executed:true}],
    [{path:file}], prior.source, prior.source, Date.now(), undefined, prior.verifiedBytes, true);
  await save(join(task.directory,"task.json"),task);
  assert.notEqual(task.last.receipt,prior.receipt);
  assert.equal(await advance(f),"DEFERRED");
});

test("an owner advance leaves nondeferred statuses and accepted parents alone", async t => {
  const f = await fixture(t);
  for (const status of ["BLOCKED","CANCELLED","REPLANNING"]) {
    f.current.milestones.T13 = status;
    await save(state(f.dir), f.current);
    assert.equal(await advance(f),status);
  }
  f.current.results.T13 = result(f.child);
  f.current.milestones.T13 = "DEFERRED";
  await save(state(f.dir), f.current);
  assert.equal(await advance(f),"DEFERRED");
});

test("drift, missing dependencies, stale or misbound failure and PASS evidence never wake", async t => {
  const f = await fixture(t);
  const record = join(f.dir,f.current.blockers.T13.record), cp = join(f.dir,"checkpoint-T117.json");
  const cases = [
    [state(f.dir), x => { delete x.results.T11; }],
    [state(f.dir), x => { x.results.T11.receiptHash = x.results.T117.receiptHash; }],
    [state(f.dir), x => { x.retired[f.failed.id] = "T14"; }],
    [state(f.dir), x => { x.results.T117.source = x.checkpoint; }],
    [record, x => { x.task = f.child.id; }], [record, x => { x.checkpoint = f.current.checkpoint; }],
    [record, x => { x.reason = sibling + ": repaired"; }],
    [f.failed.last.receipt, x => { x.checks = []; }],
    [f.child.last.receipt, x => { x.status = "NOT VERIFIED"; }],
    [join(f.child.directory,"task.json"), x => { x.refactor.id = "T11"; }],
    [join(f.child.directory,"task.json"), x => { x.refactor.revision = 1; }],
    [cp, x => { delete x.files[file]; }],
    [join(f.child.directory,"baseline.json"), x => { delete x.files[file]; }],
    [join(f.failed.directory,"task.json"), x => { x.refactor.step.depends.push("T117"); }],
  ];
  for (const [path,change] of cases) {
    const saved = await read(path), altered = structuredClone(saved);
    change(altered);
    await save(path,altered);
    assert.equal(await advance(f),"DEFERRED", String(change));
    await save(path,saved);
  }
  await writeFile(join(f.root,file),"reverted");
  f.tree = await snapshot(f.root);
  assert.equal(await advance(f),"DEFERRED");
  f.current.checkpoint = hash(f.tree);
  await save(state(f.dir),f.current);
  assert.equal(await advance(f),"DEFERRED");
});
