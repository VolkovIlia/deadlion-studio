import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { openTask, read } from "../plugins/deadlion/omp/evidence.mjs";
import { verify } from "../plugins/deadlion/omp/gate.mjs";

const fixtures = fileURLToPath(new URL("./fixtures/invariants/",import.meta.url));
const cases = [
  ["retry_phase_index","retry_phase_index_consistency","retry_phase_index_consistency"],
  ["terminal_state","terminal_state_absorption","terminal_state_absorption"],
  ["loss_resync","loss_resync","loss_handling_resync"],
  ["persistence_revision","persistence_revision_continuity","persistence_revision_continuity"],
  ["queue_occupancy","queue_occupancy","queue_occupancy_bounds"]
];
const available = spawnSync("cargo",["--version"]).status === 0;
for(const [name,obligation,invariant] of cases) {
  test("real Rust invariant gate: "+name,{skip:!available && "cargo required"},async t=>{
    const root=await mkdtemp(join(tmpdir(),"dl-invariant-gate-"));
    t.after(()=>rm(root,{recursive:true,force:true}));
    const cwd=join(root,"repo"), policy=join(root,"policy.json"), lib=join(cwd,"src/lib.rs");
    await mkdir(join(cwd,"src"),{recursive:true});
    const oldEnv = Object.fromEntries(["XDG_STATE_HOME","DL_ENGINEERING_POLICY"].map(k=>[k,process.env[k]]));
    t.after(()=>{for(const [k,v] of Object.entries(oldEnv)){
      if(v===undefined)delete process.env[k];else process.env[k]=v;
    }});
    process.env.XDG_STATE_HOME=join(root,"state");
    process.env.DL_ENGINEERING_POLICY=policy;
    const corrected=await readFile(join(fixtures,name+".rs"),"utf8");
    const defective=await readFile(join(fixtures,name+"_defective.rs"),"utf8");
    const [good,goodTests]=corrected.split("\n#[test]\n");
    const [bad,badTests]=defective.split("\n#[test]\n");
    assert.equal(goodTests,badTests,"test oracle must be identical across versions");
    const suffix="\n#[cfg(test)] mod tests;\n";
    await writeFile(lib,bad+suffix);
    const extra=name==="loss_resync" ?
      "\n#[test]\nfn queue_occupancy_bounds() { let mut q=Queue{items:Vec::new(),capacity:2,lost:0}; for n in 0..5 { q.push(n); assert!(q.items.len()<=q.capacity); } }\n" : "";
    await writeFile(join(cwd,"src/tests.rs"),"use super::*;\n#[test]\n"+goodTests+extra);
    await writeFile(join(cwd,"Cargo.toml"),'[package]\nname="invariant_fixture"\nversion="0.1.0"\nedition="2021"\n');
    await writeFile(join(cwd,".gitignore"),"target/\n");
    execFileSync("cargo",["generate-lockfile","--offline"],{cwd,stdio:"ignore"});
    const git=(...args)=>execFileSync("git",["-C",cwd,"-c","user.name=fixture","-c","user.email=fixture@test",...args]);
    git("init","-q");git("add",".");git("commit","-qm","defective baseline");
    const step={name:"targeted invariant",type:"invariant",scope:["src/lib.rs"],
      argv:["cargo","test","--offline","--lib"],invariants:["tests::"+invariant],
      obligations:{[obligation]:"tests::"+invariant}};
    if(name==="loss_resync"){
      step.invariants.push("tests::queue_occupancy_bounds");
      step.obligations.queue_occupancy="tests::queue_occupancy_bounds";
    }
    await writeFile(policy,JSON.stringify({checks:[step],protectedPaths:["src/tests.rs"]}));
    const task=await openTask({cwd},"Correct the stateful pipeline implementation.");
    // Ensure the defective version is in changed scope without modifying its
    // behavior or the pinned test oracle.
    await writeFile(lib,bad+suffix+"// candidate\n");
    const failure=await verify(task,undefined,Infinity);
    const failed=await read(failure.receipt);
    assert.notEqual(failure.status,"PASS");
    assert.notEqual(failed.checks.find(c=>c.name==="plan: targeted invariant")?.status,"PASS");
    assert.ok(failed.checks.find(c=>c.name==="stateful pipeline invariants")?.missing.some(row=>row.id===obligation),
      JSON.stringify(failed.checks));
    await writeFile(lib,good+suffix);
    const success=await verify(task,undefined,Infinity);
    const passed=await read(success.receipt);
    assert.equal(passed.checks.find(c=>c.name==="plan: targeted invariant")?.status,"PASS",JSON.stringify(passed.checks));
    assert.equal(passed.checks.find(c=>c.name==="stateful pipeline invariants"),undefined,JSON.stringify(passed.checks));
    assert.equal(success.status,"PASS",JSON.stringify(passed.checks));
    assert.equal(passed.receiptScope.kind,"CHANGED_SCOPE");
  });
}
