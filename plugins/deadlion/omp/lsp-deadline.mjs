// Native OMP cancellation is cooperative. Bound the caller's wait even when
// a host API does not settle, but do not start a competing request on the
// same workspace until the abandoned call really finishes.
import { resolve } from "node:path";

export async function withLspDeadline(parent, ms, action) {
  parent?.throwIfAborted();
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  const timer = setTimeout(() => controller.abort(new Error("Native LSP deadline exceeded")), Math.max(1, ms));
  let abort;
  try {
    return await new Promise((ok, fail) => {
      abort = () => fail(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) return abort();
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return action(signal);
      }).then(value => signal.aborted ? fail(signal.reason) : ok(value), fail);
    });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

const native = new Map();
const snapshots = new Map();

function start(slots, key, action) {
  const slot = { waiters: new Set() };
  slots.set(key, slot);
  const done = () => {
    if (slots.get(key) === slot) slots.delete(key);
    for (const wake of slot.waiters) wake();
    slot.waiters.clear();
  };
  const result = Promise.resolve().then(action);
  result.then(done, done);
  return result;
}

function waitForRelease(slot, signal) {
  signal.throwIfAborted();
  return new Promise((ok, fail) => {
    const cleanup = () => {
      slot.waiters.delete(wake);
      signal.removeEventListener("abort", abort);
    };
    const wake = () => { cleanup(); ok(); };
    const abort = () => { cleanup(); fail(signal.reason); };
    slot.waiters.add(wake);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}

export function nativeLspAttempt(cwd, parent, ms, action) {
  const key = resolve(cwd);
  return withLspDeadline(parent, ms, async signal => {
    while (native.has(key)) await waitForRelease(native.get(key), signal);
    signal.throwIfAborted();
    return start(native, key, () => { signal.throwIfAborted(); return action(signal); });
  });
}

// Observation hooks are not the verifier. Never queue a whole-tree scan for
// every diagnostic in a fan-out; leave missing binding inconclusive and let
// the final gate run its normal full snapshot/probe.
export function diagnosticSnapshotAttempt(root, parent, action, ms = 500) {
  const key = resolve(root);
  if (snapshots.has(key)) return Promise.resolve(undefined);
  return withLspDeadline(parent, ms, signal => {
    if (snapshots.has(key)) return;
    return start(snapshots, key, () => { signal.throwIfAborted(); return action(signal); });
  }).catch(() => undefined);
}
