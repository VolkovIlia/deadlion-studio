import test from "node:test";
import assert from "node:assert/strict";
import { hover } from "../plugins/deadlion/omp/lsp.mjs";

const target = { line: 4, column: 20 };
const usable = { details: { success: true, serverName: "pylsp" },
  content: [{ type: "text", text: "list[int]" }] };

test("native hover retries once after an unavailable response", async () => {
  let attempts = 0;
  const result = await hover("/tmp", "/tmp/file.py", target, undefined, async (_cwd, input, signal) => {
    assert.equal(input.action, "hover");
    assert.equal(input.timeout, 3);
    assert.equal(signal.aborted, false);
    return ++attempts === 1 ? { details: { success: false }, content: [] } : usable;
  });
  assert.equal(attempts, 2);
  assert.deepEqual(result, { source: "pylsp", target, text: "list[int]" });
});

test("successful hover makes no extra request", async () => {
  let attempts = 0;
  await hover("/tmp", "/tmp/file.py", target, undefined, async () => { attempts++; return usable; });
  assert.equal(attempts, 1);
});

test("empty or failed hover cannot become positive type evidence", async () => {
  let attempts = 0;
  await assert.rejects(hover("/tmp", "/tmp/file.py", target, undefined, async () => {
    attempts++;
    return { details: { success: true, serverName: "pylsp" }, content: [] };
  }), /no usable evidence/);
  assert.equal(attempts, 2);
});

test("mission cancellation prevents retry and discards late results", async () => {
  const controller = new AbortController();
  let attempts = 0;
  await assert.rejects(hover("/tmp", "/tmp/file.py", target, controller.signal, async () => {
    attempts++;
    controller.abort(new Error("mission cancelled"));
    return usable;
  }), /mission cancelled/);
  assert.equal(attempts, 1);
});
