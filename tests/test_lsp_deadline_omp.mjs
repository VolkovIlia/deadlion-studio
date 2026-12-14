import test from "node:test";
import assert from "node:assert/strict";
import { nativeLspAttempt, diagnosticSnapshotAttempt } from "../plugins/deadlion/omp/lsp-deadline.mjs";

test("uncooperative native call times out without overlapping a retry", async () => {
  let finish, calls = 0;
  const stuck = new Promise(resolve => { finish = resolve; });
  try {
    await assert.rejects(nativeLspAttempt("/stuck", undefined, 15, () => { calls++; return stuck; }), /deadline/);
    await assert.rejects(nativeLspAttempt("/stuck", undefined, 15, () => { calls++; return "OK"; }), /deadline/);
    assert.equal(calls, 1);
    assert.equal(await nativeLspAttempt("/other", undefined, 100, () => "independent"), "independent");
  } finally { finish("late OK"); }
  assert.equal(await nativeLspAttempt("/stuck", undefined, 100, () => { calls++; return "fresh"; }), "fresh");
  assert.equal(calls, 2);
});

test("cancelled queued request never starts after the previous request settles", async () => {
  let finish, started;
  const entered = new Promise(resolve => { started = resolve; });
  const first = nativeLspAttempt("/queued", undefined, 1000, () => { started(); return new Promise(resolve => { finish = resolve; }); });
  await entered;
  const ctrl = new AbortController();
  let calls = 0;
  const queued = nativeLspAttempt("/queued", ctrl.signal, 1000, () => { calls++; });
  ctrl.abort(new Error("mission cancelled"));
  await assert.rejects(queued, /mission cancelled/);
  finish("first");
  assert.equal(await first, "first");
  assert.equal(calls, 0);
});

test("observation snapshots skip fan-out and discard late bindings", async () => {
  let finish, started, calls = 0;
  const entered = new Promise(resolve => { started = resolve; });
  const first = diagnosticSnapshotAttempt("/tree", undefined, () => {
    calls++; started(); return new Promise(resolve => { finish = resolve; });
  }, 20);
  await entered;
  assert.equal(await diagnosticSnapshotAttempt("/tree", undefined, () => { calls++; return "wrong"; }), undefined);
  assert.equal(await first, undefined);
  assert.equal(await diagnosticSnapshotAttempt("/tree", undefined, () => { calls++; return "wrong"; }), undefined);
  assert.equal(calls, 1);
  finish("old snapshot");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await diagnosticSnapshotAttempt("/tree", undefined, () => "fresh"), "fresh");
});
