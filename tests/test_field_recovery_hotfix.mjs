import assert from "node:assert/strict";
import test from "node:test";
import { recoveryDecision } from "../plugins/deadlion/omp/recovery.mjs";
test("quota failure is infrastructure rather than algorithm regression", () => {
  for (const reason of ["Cannot write: Disk quota exceeded", "ENOSPC", "No space left on device"]) {
    const report = { failures: [{ name: "approved contracts", status: "NOT VERIFIED", reason }] };
    assert.equal(recoveryDecision({}, report).cause, "ENVIRONMENT");
  }
});
