import assert from "node:assert/strict";
import test from "node:test";
import { recoveryDecision } from "../plugins/deadlion/omp/recovery.mjs";
test("quota failure is infrastructure rather than algorithm regression", () => {
  for (const reason of ["Cannot write: Disk quota exceeded", "ENOSPC", "No space left on device"]) {
    const report = { failures: [{ name: "approved contracts", status: "NOT VERIFIED", reason }] };
    assert.equal(recoveryDecision({}, report).cause, "ENVIRONMENT");
  }
});

test("malformed or absent verifier JSON retains infrastructure failure and never passes", async () => {
  const { commandEvidence } = await import("../plugins/deadlion/omp/gate.mjs");
  for (const stdout of ["", "not JSON", "null", "[]"]) {
    const report = commandEvidence("approved contracts", {
      code: 2, stdout, stderr: "tar: Cannot write: Disk quota exceeded"
    }, true);
    assert.equal(report.status, "NOT VERIFIED");
    assert.match(report.reason, /Disk quota exceeded/);
    assert.equal(recoveryDecision({}, { failures: [report] }).cause, "ENVIRONMENT");
  }
  assert.equal(commandEvidence("contract", {code:0, stdout:"{}", stderr:""}, true).status, "NOT VERIFIED");
  assert.equal(commandEvidence("contract", {code:2, stdout:'{"status":"VERIFIED"}', stderr:""}, true).status, "NOT VERIFIED");
  assert.equal(commandEvidence("contract", {code:0, stdout:'{"status":"VERIFIED"}', stderr:""}, true).status, "PASS");
});


test("typed infrastructure failure overrides a generic contract name",()=>{
  const report={failures:[{name:"approved contracts",status:"NOT VERIFIED",
    failureKind:"INFRASTRUCTURE",stage:"archive_extract",reason:"archive failed"}]};
  assert.equal(recoveryDecision({},report).cause,"ENVIRONMENT");
});
