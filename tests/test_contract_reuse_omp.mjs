import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digest, save } from "../plugins/deadlion/omp/evidence.mjs";
import { contractEnvironment, loadContractEvidence, rememberContractEvidence, reviewedExclusions,
  scopedContractIdentity } from "../plugins/deadlion/omp/contract-reuse.mjs";

const contract = {benchmark:{candidate_files:["catalog"],dependency_scope_complete:true,
  dependency_paths:["src/catalog.rs","Cargo.toml"],
  reviewed_non_dependency_paths:["MANIFEST.sha256","reports/acceptance.json","src/catalog.rs"]}};
const tree = {root:"/project",base:"base",git:true,
  files:{"catalog":[null,[33188,"code"]],"src/catalog.rs":[null,[33188,"src"]],
    "MANIFEST.sha256":[null,[33188,"old"]],"reports/acceptance.json":[null,[33188,"old"]]}};
const task = {id:"mission",baselineHash:"baseline",base:"base",policy:{},approvalHash:"approved"};
const tools = {integration:"verifier",core:"core"};
const name = "performance contract",argv=["dl-perf-gate","contract"],env={PATH:"/usr/bin"};
const key = (tree,taskOverride=task,toolOverride=tools,excluded=reviewedExclusions(contract,".",".performance/catalog/contract.json")) =>
  scopedContractIdentity(taskOverride,tree,toolOverride,name,argv,env,excluded);

test("only explicit nondependencies can change without invalidating the performance sample",()=>{
  assert.deepEqual(reviewedExclusions(contract,".",".performance/catalog/contract.json"),
    ["MANIFEST.sha256","reports/acceptance.json"]);
  const artifact={...tree,files:{...tree.files,"MANIFEST.sha256":[null,[33188,"new"]]}};
  assert.equal(key(tree),key(artifact));
  const source={...artifact,files:{...artifact.files,"src/catalog.rs":[null,[33188,"new"]]}};
  assert.notEqual(key(tree),key(source));
  assert.notEqual(key(tree,task,tools,[]),key(artifact,task,tools,[]));
  assert.notEqual(key(tree),key(tree,{...task,policy:{checks:[{name:"new"}]}}));
  assert.notEqual(key(tree),key(tree,task,{...tools,integration:"new"}));
});

test("RPC restart preserves the measured environment; workload inputs still invalidate reuse", () => {
  const original = {PATH:"/bin", LANG:"C", DL_VERDICT_FILE:"/first/verdict", DL_OPERATION_RESULT_FILE:"/first/operation.json", DL_RESUME_TASK:"0"};
  const resumed = {...original, DL_VERDICT_FILE:"/second/verdict", DL_OPERATION_RESULT_FILE:"/second/operation.json", DL_RESUME_TASK:"1"};
  const prepared = source => contractEnvironment(task, "approved contracts", source);
  const id = source => scopedContractIdentity(task, tree, tools, "approved contracts", argv, prepared(source), []);
  assert.deepEqual(prepared(resumed), {PATH:"/bin", LANG:"C", DL_PERF_BASE:"base", DL_PERF_PROJECT_SCOPE:"conservative"});
  assert.equal(id(original), id(resumed));
  assert.notEqual(id(original), id({...resumed, LANG:"de_DE.UTF-8"}));
});

test("stable partial gate evidence survives reload, but tampering or incomplete runs do not",async t=>{
  const directory=await mkdtemp(join(tmpdir(),"dl-contract-reuse-"));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const current={...task,directory};
  const identity=key(tree);
  const receipt=join(directory,"gate-12345678-1234-1234-1234-123456789abc.json");
  const check={name,status:"PASS",data:{status:"VERIFIED"},contractIdentity:identity,contractArgv:argv};
  const evidence={task:task.id,baselineHash:task.baselineHash,policy:task.policy,
    stableInputs:true,status:"NOT VERIFIED",checks:[check,{name:"artifact",status:"FAIL"}]};
  await save(receipt,evidence);
  await rememberContractEvidence(current,evidence,receipt,digest(JSON.stringify(evidence)));
  const restored=JSON.parse(JSON.stringify(current));
  assert.equal((await loadContractEvidence(restored,restored.contractEvidence,identity,name)).status,"PASS");
  assert.equal(await loadContractEvidence(restored,restored.contractEvidence,"other",name),undefined);
  await save(receipt,{...evidence,checks:[]});
  assert.equal(await loadContractEvidence(restored,restored.contractEvidence,identity,name),undefined);
  const interrupted={...task,directory};
  await rememberContractEvidence(interrupted,{...evidence,stableInputs:false},receipt,"hash");
  assert.equal(interrupted.contractEvidence,undefined);
});
