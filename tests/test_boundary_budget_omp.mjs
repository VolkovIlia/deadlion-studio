import assert from 'node:assert/strict';
import test from 'node:test';
import {boundaryBudgetProof} from '../plugins/deadlion/omp/boundary-budget.mjs';

const why = 'Historical caps, not current import counts.';
const bytes = value => Buffer.from(JSON.stringify(value));
const budget = (modules, extra = {}) => bytes({_why: why, modules, ...extra});
const old = budget({automation: 30, other: 351}, {total: 387});
const next = budget({other: 351, automation: 27});

// The recorded historical total was already stale before the edit.
test('reports changed caps and computed budget sums, not observed imports', async () => {
  assert.deepEqual(await boundaryBudgetProof(old, next), {
    beforeBudgetTotal: 381, afterBudgetTotal: 378, removedDerivedTotal: true,
    changedModules: [{module: 'automation', before: 30, after: 27}],
  });
  assert.deepEqual((await boundaryBudgetProof(old, old)).changedModules, []);
  assert.deepEqual((await boundaryBudgetProof(next, next)).changedModules, []);
});

test('permits a retained total only if accurate, except for an untouched baseline', async () => {
  const lower = {automation: 27, other: 351};
  const retained = await boundaryBudgetProof(old, budget(lower, {total: 378}));
  assert.equal(retained.afterBudgetTotal, 378);
  assert.equal(retained.removedDerivedTotal, false);
  for (const total of [387, 381, 377])
    await assert.rejects(boundaryBudgetProof(old, budget(lower, {total})));
  await assert.rejects(boundaryBudgetProof(old, budget({automation: 30, other: 351}, {total: 386})));
  await assert.rejects(boundaryBudgetProof(next, budget(lower, {total: 378})));
});

test('comparison is per module with exact key and metadata preservation', async () => {
  for (const candidate of [budget({automation: 1, other: 352}), budget({other: 350}),
    budget({automation: 1, other: 350, new: 0}), budget({Automation: 20, other: 350}),
    budget({automation: 20, other: 350}, {_why: why + '!'}),
    bytes({modules: {automation: 20, other: 350}}), budget({automation: 20, other: 350}, {why}),
  ]) await assert.rejects(boundaryBudgetProof(old, candidate));
});

const doc = fields => Buffer.from(`{"_why":"w","modules":{${fields}}}`);

test('module labels are opaque data including prototype names', async () => {
  const proof = await boundaryBudgetProof(doc('"__proto__":1,"constructor":2'),
    doc('"constructor":1,"__proto__":0'));
  assert.deepEqual(proof.changedModules, [
    {module: '__proto__', before: 1, after: 0}, {module: 'constructor', before: 2, after: 1},
  ]);
});

test('rejects duplicate decoded keys in either input, before any normalization', async () => {
  for (const bad of [doc('"x":1,"\\u0078":0'), bytes(null),
    Buffer.from('{"_why":"bad","_w\\u0068y":"w","modules":{"x":0}}'),
    Buffer.from('{"_why":"w","modules":{"x":1},"modules":{"x":0}}'),
  ]) {
    await assert.rejects(boundaryBudgetProof(bad, doc('"x":0')));
    await assert.rejects(boundaryBudgetProof(doc('"x":1'), bad));
  }
});

test('rejects noninteger lexemes, unsafe integers and sums, even at bind', async () => {
  for (const token of ['false', 'true', 'null', '"1"', '-0', '-1', '01', '1e0',
    '1.0', '0.000000000000000000001', '1.00000000000000001', '1e-999', '1e999',
    'NaN', '9007199254740992', '9007199254740993', '{}', '[]']) {
    for (const bad of [doc(`"x":${token}`), Buffer.from(`{"_why":"w","modules":{"x":1},"total":${token}}`)])
      await assert.rejects(boundaryBudgetProof(bad, bad), token);
  }
  const overflow = doc('"x":9007199254740991,"y":1');
  await assert.rejects(boundaryBudgetProof(overflow, overflow));
});

test('rejects malformed encoding, structure, unknown fields and oversized inputs', async () => {
  for (const bad of [bytes({_why: [], modules: {a: 1}}), bytes({_why: 'w', modules: []}),
    budget({}), bytes({}), budget({x: 1}, {ignored: null}), Buffer.from('{"modules":{"x":1},}'),
    Buffer.concat([next, Buffer.from(' null')]), Buffer.concat([Buffer.from('{"_why":"'),
      Buffer.of(0xff), Buffer.from('","modules":{"x":1}}')]), Buffer.alloc(1024 * 1024, 32),
    next.toString(), budget({'': 1}), budget({['a'.repeat(1000)]: 1}),
  ]) await assert.rejects(boundaryBudgetProof(bad, bad));
});
