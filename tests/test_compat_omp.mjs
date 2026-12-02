import test from "node:test";
import assert from "node:assert/strict";
import { compatibility, lifecycleContext } from "../plugins/deadlion/omp/omp-compat.mjs";

test("host version never grants or removes lifecycle capability",()=>{
  const pi={appendEntry(){}};
  const ctx={abort(){},sessionManager:{getSessionId(){},getBranch(){}}};
  assert.equal(lifecycleContext(pi,ctx),true);
  assert.deepEqual(compatibility("omp/19.4.1",true),compatibility("omp/99.0.0",true));
  assert.equal(compatibility("omp/99.0.0",true).lifecycle,"API PRESENT");
  assert.equal(compatibility("omp/19.2.0",false).lifecycle,"NOT VERIFIED");
  assert.equal(compatibility("omp/19.2.0",true).core,"NOT VERIFIED");
  assert.equal(lifecycleContext(pi,{...ctx,abort:undefined}),false);
});
