import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openTask, read, rustCompilerArgv, validatePolicy } from "../plugins/deadlion/omp/evidence.mjs";
import { verify, applyRustCompilerEvidence, bindRustCompilerEvidence } from "../plugins/deadlion/omp/gate.mjs";

const step={name:"compiler equivalence",type:"rust-compiler",server:"rust-analyzer",
  scope:["src/lib.rs"],argv:rustCompilerArgv};
test("compiler equivalence is explicit, scoped and never overrides a current error",()=>{
  assert.throws(()=>validatePolicy({checks:[{...step,argv:["true"]}]},[],{}),/compiler equivalence/);
  const check={name:"plan: compiler equivalence",status:"PASS",data:{code:0,stdout:""}};
  bindRustCompilerEvidence(check,step);
  assert.equal(check.status,"NOT VERIFIED");
  check.status="PASS";
  check.data.stdout=JSON.stringify({reason:"compiler-artifact",target:{src_path:"/fixture/src/lib.rs"}})+"\n"+
    JSON.stringify({reason:"build-finished",success:true})+"\n";
  bindRustCompilerEvidence(check,step);
  const rows=[check,{name:"lsp src/lib.rs",status:"FAIL",server:"rust-analyzer"},
    {name:"lsp src/other.rs",status:"NOT VERIFIED"},
    {name:"lsp src/lib.rs",status:"NOT VERIFIED",requiredServers:["other"]},
    {name:"lsp src/lib.rs",status:"INCONCLUSIVE",server:"rust-analyzer"}];
  applyRustCompilerEvidence(rows);
  assert.deepEqual(rows.slice(1).map(row=>row.status),["FAIL","NOT VERIFIED","NOT VERIFIED","NOT APPLICABLE"]);
  assert.equal(rows.at(-1).lspStatus,"INCONCLUSIVE");
});

test("real Cargo check fails broken Rust and accepts corrected bytes with explicit substitute",
  {skip:spawnSync("cargo",["--version"]).status!==0},async t=>{
  const root=await mkdtemp(join(tmpdir(),"dl-rust-equivalent-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const cwd=join(root,"repo"),policy=join(root,"policy.json");
  await mkdir(join(cwd,"src"),{recursive:true});
  const old=Object.fromEntries(["XDG_STATE_HOME","DL_ENGINEERING_POLICY"].map(k=>[k,process.env[k]]));
  t.after(()=>{for(const [k,v] of Object.entries(old)){
    if(v===undefined)delete process.env[k];else process.env[k]=v;
  }});
  process.env.XDG_STATE_HOME=join(root,"state");
  process.env.DL_ENGINEERING_POLICY=policy;
  await writeFile(join(cwd,"Cargo.toml"),'[package]\nname="compiler_fixture"\nversion="0.1.0"\nedition="2021"\n');
  await writeFile(join(cwd,".gitignore"),"target/\n");
  const lib=join(cwd,"src/lib.rs");
  await writeFile(lib,"pub fn value() -> u32 { 1 }\n");
  execFileSync("cargo",["generate-lockfile","--offline"],{cwd,stdio:"ignore"});
  const git=(...args)=>execFileSync("git",["-C",cwd,"-c","user.name=fixture","-c","user.email=fixture@test",...args]);
  git("init","-q");git("add",".");git("commit","-qm","baseline");
  await writeFile(policy,JSON.stringify({requireLsp:true,checks:[step,
    {name:"behavior",type:"functional",scope:["src/lib.rs"],argv:["python3","-c","from pathlib import Path; assert Path('src/lib.rs').is_file()"]}]}));
  const task=await openTask({cwd},"Correct the Rust source.");
  await writeFile(lib,'pub fn value() -> u32 { "bad" }\n');
  const failed=await verify(task,undefined,Infinity);
  assert.notEqual(failed.status,"PASS");
  await writeFile(lib,"pub fn value() -> u32 { 42 }\n");
  const result=await verify(task,undefined,Infinity);
  const receipt=await read(result.receipt);
  assert.equal(result.status,"PASS",JSON.stringify(receipt.checks));
  const lsp=receipt.checks.find(c=>c.name==="lsp src/lib.rs");
  assert.equal(lsp.lspStatus,"NOT VERIFIED");
  assert.equal(lsp.equivalentEvidence,"plan: compiler equivalence");
});