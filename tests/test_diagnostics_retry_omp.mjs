import test from "node:test";
import assert from "node:assert/strict";
import { diagnosticSummary } from "../plugins/deadlion/omp/lsp.mjs";

const error = {details:{success:true,serverName:"clangd"}, content:[{type:"text",text:"1 error\nunknown_cpp_name"}]};
const clean = {details:{success:true,serverName:"clangd"}, content:[{type:"text",text:"OK"}]};
const incomplete = {details:{success:false},content:[{type:"text",text:"still pending"}]};
const run = (request,signal,ms) => diagnosticSummary("/tmp","main.cpp",signal,"omp/99.0.0",request,ms);

test("cold native timeout retries within the same request budget and observes the real error", async () => {
  let attempts=0;
  const report=await run(async (_cwd,input,signal)=>{
    assert.equal(input.action,"diagnostics");
    assert.equal(input.file,"main.cpp");
    if (++attempts===1) throw new Error("Operation aborted");
    assert.equal(signal.aborted,false);
    return error;
  });
  assert.equal(attempts,2);
  assert.equal(report.status,"FAIL");
  assert.match(report.output,/unknown_cpp_name/);
});

test("incomplete summaries retry, complete errors and clean results do not",async()=>{
  let attempts=0;
  assert.equal((await run(async()=>++attempts===1?incomplete:error)).status,"FAIL");
  assert.equal(attempts,2);
  for(const [response,status] of [[error,"FAIL"],[clean,"PASS"]]){
    attempts=0;
    assert.equal((await run(async()=>{attempts++;return response})).status,status);
    assert.equal(attempts,1);
  }
});

test("exhausted diagnostic attempts never become positive evidence",async()=>{
  let attempts=0;
  const report=await run(async()=>{attempts++;throw new Error("Operation aborted")});
  assert.equal(attempts,2);
  assert.equal(report.status,"INCONCLUSIVE");
  assert.match(report.reason,/Operation aborted/);
});

test("parent cancellation forbids retry and rejects a late clean result",async()=>{
  const controller=new AbortController();
  let attempts=0;
  await assert.rejects(run(async()=>{attempts++;controller.abort(new Error("mission cancelled"));return clean},controller.signal),/mission cancelled/);
  assert.equal(attempts,1);
});

test("a locally timed-out response cannot clear a diagnostic",async()=>{
  let attempts=0;
  const report=await run(async(_cwd,_input,signal)=>{
    if(++attempts===1) {
      await new Promise(resolve=>setTimeout(resolve,30));
      assert.equal(signal.aborted,true);
      return clean;
    }
    return error;
  },undefined,[5,1000]);
  assert.equal(attempts,2);
  assert.equal(report.status,"FAIL");
});

test("never-settling native diagnostics returns inconclusive and does not start another request", async () => {
  let attempts=0, finish;
  try {
    const report=await diagnosticSummary("/never-settling","main.cpp",undefined,"omp/99.0.0",()=>{
      attempts++;
      return new Promise(resolve=>{finish=resolve;});
    },[15,15]);
    assert.equal(report.status,"INCONCLUSIVE");
    assert.match(report.reason,/deadline/);
    assert.equal(attempts,1);
  } finally { finish?.(clean); }
});
