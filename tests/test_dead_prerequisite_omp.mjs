import assert from 'node:assert/strict';
import test from 'node:test';
import { validateTechnicalRevision } from '../plugins/deadlion/omp/refactor-plan.mjs';
import { declaredProtectedInputs } from '../plugins/deadlion/omp/gate.mjs';
import { declaredInputs, projectPath } from '../plugins/deadlion/omp/input-diff.mjs';
import { protectedInputPaths } from '../plugins/deadlion/omp/deferred-retry.mjs';

const header = 'Status: active\n\n';

// The parser is exercised through validateTechnicalRevision's caller in the live
// path; here the same shape is built directly so the rule is isolated.
const step = (id, scope, depends, extra = {}) => ({
  id, title: 'Do ' + id, scope: scope.split(',').map(s => s.trim()), owners: {}, depends,
  verify: 'python3 -m pytest -q ' + scope, change: 'Implement ' + id, test: id + ' works',
  advisory: [], unsupported: [], required: [], checks: [], ...extra,
});

test('a revision retires a dead prerequisite and moves every dependent edge', () => {
  const current = {
    text: header, planHash: 'before',
    steps: { T1: step('T1', 'src/a.txt', []), T2: step('T2', 'tests/test_old.py', ['T1']), T3: step('T3', 'src/b.txt', ['T2']) },
    results: { T1: { task: 'x' } },
  };
  const proposed = {
    text: header, planHash: 'after',
    steps: {
      T1: step('T1', 'src/a.txt', []),
      T3: step('T3', 'src/b.txt', ['T4']),
      T4: step('T4', 'tests/test_old.py', ['T1'], { retires: ['T2'] }),
    },
  };
  assert.doesNotThrow(() => validateTechnicalRevision(current, proposed));
});

test('retirement refuses an accepted milestone, a missing replacement and an unmoved edge', () => {
  const current = {
    text: header, planHash: 'before',
    steps: { T1: step('T1', 'src/a.txt', []), T2: step('T2', 'tests/test_old.py', ['T1']), T3: step('T3', 'src/b.txt', ['T2']) },
    results: {},
  };
  const withResults = structuredClone(current);
  withResults.results = { T2: { task: 'x' } };
  assert.throws(() => validateTechnicalRevision(withResults, {
    text: header, steps: { T1: step('T1', 'src/a.txt', []), T3: step('T3', 'src/b.txt', ['T4']),
      T4: step('T4', 'tests/test_old.py', ['T1'], { retires: ['T2'] }) },
  }), /Only an unverified milestone can be retired/);
  assert.throws(() => validateTechnicalRevision(current, {
    text: header, steps: { T1: step('T1', 'src/a.txt', []), T3: step('T3', 'src/b.txt', ['T4']),
      T4: step('T4', 'src/other.txt', ['T1'], { retires: ['T2'] }) },
  }), /must cover the retired scope/);
  assert.throws(() => validateTechnicalRevision(current, {
    text: header, steps: { T1: step('T1', 'src/a.txt', []), T3: step('T3', 'src/b.txt', ['T2']),
      T4: step('T4', 'tests/test_old.py', ['T1'], { retires: ['T2'] }) },
  }), /Replacement dependency is required/);
  assert.throws(() => validateTechnicalRevision(current, {
    text: header, steps: { T1: step('T1', 'src/a.txt', []), T2: step('T2', 'tests/test_old.py', ['T1']),
      T3: step('T3', 'src/b.txt', ['T2']) },
  }), /Provide new, independently verifiable prerequisite work/);
});

test('a milestone may change only the oracle bytes its own scope declares', () => {
  const task = { root: '/repo', refactor: { step: { scope: ['src/a.py', 'tests/test_a.py'] } } };
  // The verifier pins absolute paths while the plan scope is project-relative.
  assert.deepEqual(declaredProtectedInputs(task, ['/repo/tests/test_a.py']), ['/repo/tests/test_a.py']);
  assert.deepEqual(declaredProtectedInputs(task, ['tests/test_a.py']), ['tests/test_a.py']);
  assert.equal(declaredProtectedInputs(task, ['/repo/tests/test_b.py']), undefined);
  assert.equal(declaredProtectedInputs(task, ['/repo/tests/test_a.py', '/repo/tests/test_b.py']), undefined);
  assert.equal(declaredProtectedInputs(task, ['/elsewhere/tests/test_a.py']), undefined);
  assert.equal(declaredProtectedInputs({}, ['tests/test_a.py']), undefined);
  assert.equal(projectPath('/repo', '/repo/tests/test_a.py'), 'tests/test_a.py');
  assert.equal(projectPath('/repo', '../escape.py'), undefined);
  assert.deepEqual(declaredInputs(['tests/test_a.py'], '/repo', ['/repo/tests/test_a.py']), ['/repo/tests/test_a.py']);
  const reason = 'Protected verification input changed: /root/tests/test_a.py, /root/tests/test_b.py. ' +
    'Oracle and approved-input changes invalidate the evidence; requalification is blocked.';
  assert.deepEqual(protectedInputPaths(reason, '/root'), ['tests/test_a.py', 'tests/test_b.py']);
  assert.deepEqual(protectedInputPaths('Verification inputs changed (x).', '/root'), []);
});
