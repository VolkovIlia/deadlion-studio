import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openTask, read } from "../plugins/deadlion/omp/evidence.mjs";
import { verify } from "../plugins/deadlion/omp/gate.mjs";

const available=["cargo","ast-grep"].every(command=>spawnSync(command,["--version"]).status===0);
test("real Standard gate refuses a correct but quadratic Rust event handler",
  {skip:!available && "cargo and ast-grep required"},async t=>{
  const root=await mkdtemp(join(tmpdir(),"dl-growth-gate-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const cwd=join(root,"repo"), policy=join(root,"policy.json"), lib=join(cwd,"src/lib.rs");
  await mkdir(join(cwd,"src"),{recursive:true});
  const old=Object.fromEntries(["XDG_STATE_HOME","DL_ENGINEERING_POLICY"].map(k=>[k,process.env[k]]));
  t.after(()=>{for(const [k,v] of Object.entries(old)){
    if(v===undefined)delete process.env[k];else process.env[k]=v;
  }});
  process.env.XDG_STATE_HOME=join(root,"state");
  process.env.DL_ENGINEERING_POLICY=policy;
  const source=operation=>`struct Engine { cells: Vec<u64>, total: u64 }
impl Engine {
  fn on_event(&mut self, value: u64) {
    self.cells.push(value);
    ${operation}
  }
  fn rebuild(&mut self) { self.total = self.cells.iter().sum::<u64>(); }
}
#[cfg(test)] mod tests;
`;
  await writeFile(lib,source("self.total += value;"));
  await writeFile(join(cwd,"src/tests.rs"),`use super::*;
#[test]
fn exact_result() {
  let mut engine=Engine{cells:Vec::new(),total:0};
  for n in 0..64 { engine.on_event(n); assert_eq!(engine.total,(0..=n).sum()); }
}
`);
  await writeFile(join(cwd,"Cargo.toml"),'[package]\nname="growth_fixture"\nversion="0.1.0"\nedition="2021"\n');
  await writeFile(join(cwd,".gitignore"),"target/\n");
  execFileSync("cargo",["generate-lockfile","--offline"],{cwd,stdio:"ignore"});
  const git=(...args)=>execFileSync("git",["-C",cwd,"-c","user.name=fixture","-c","user.email=fixture@test",...args]);
  git("init","-q");git("add",".");git("commit","-qm","incremental baseline");
  await writeFile(policy,JSON.stringify({tests:["cargo","test","--offline","--lib"],
    testsScope:["src/lib.rs"],protectedPaths:["src/tests.rs"]}));
  const task=await openTask({cwd},"Implement the event handler.");
  assert.equal(task.mode,"Standard");
  await writeFile(lib,source("self.rebuild();"));
  const rejected=await verify(task,undefined,Infinity);
  const evidence=await read(rejected.receipt);
  assert.equal(evidence.checks.find(c=>c.name==="functional tests")?.status,"PASS");
  assert.equal(task.mode,"Performance");
  assert.ok(evidence.checks.some(c=>c.name.startsWith("algorithmic disposition ")&&c.status==="NOT VERIFIED"),
    JSON.stringify(evidence.checks));
  assert.notEqual(rejected.status,"PASS");
  await writeFile(lib,source("self.total += value; // verified incremental variant"));
  const accepted=await verify(task,undefined,Infinity);
  assert.equal(accepted.status,"PASS",JSON.stringify((await read(accepted.receipt)).checks));
  assert.equal(accepted.receiptScope.kind,"CHANGED_SCOPE");
});
