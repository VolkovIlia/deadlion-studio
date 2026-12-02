import test from "node:test";
import assert from "node:assert/strict";
import { changedArea, coverageFor } from "../plugins/deadlion/omp/coverage.mjs";
import { neededInMilestone, verify } from "../plugins/deadlion/omp/gate.mjs";
import { validatePolicy, openTask, read } from "../plugins/deadlion/omp/evidence.mjs";
import { validateCheckSchedule, eligibleScheduledNames } from "../plugins/deadlion/omp/check-schedule.mjs";
import { parsePlan } from "../plugins/deadlion/omp/refactor-plan.mjs";

const late={name:"ui flow",type:"invariant",eligibleFrom:"T2",scope:["crates/front/tests/ui_flow.rs"],
  argv:["cargo","test","--locked","--test","ui_flow"],invariants:["flow"]};
const early={name:"workspace build",type:"functional",scope:["."],argv:["cargo","test","--workspace"]};
const policy={checks:[early,late]};
const step=(id,scope,depends,checks=[])=>({id,scope,depends,checks});
const steps={T1:step("T1",["Cargo.lock"],[]),T2:step("T2",["crates/front"],["T1"],["plan: ui flow"]),
  T3:step("T3",["crates/front"],["T2"]),T4:step("T4",["Cargo.lock"],[])};
const area=changedArea(["Cargo.lock"],{"Cargo.toml":{},"Cargo.lock":{},"crates/core/Cargo.toml":{},"crates/front/Cargo.toml":{}});
const task=(id,results={})=>({policy,refactor:{id,step:steps[id],eligibleChecks:eligibleScheduledNames(policy,steps,id,results)}});
test("shared Cargo boundary cannot select future invariant, but eligible and final checks remain required",()=>{
  assert.deepEqual(area[0].affectedComponents,[".","crates/core","crates/front"]);
  validateCheckSchedule(policy,steps);
  assert.equal(neededInMilestone(task("T1"),early,area),true);
  assert.equal(neededInMilestone(task("T1"),late,area),false);
  assert.equal(neededInMilestone(task("T1"),{...late,eligibleFrom:undefined},area),true);
  assert.equal(neededInMilestone(task("T2"),late,area),true);
  assert.equal(neededInMilestone(task("T3"),late,area),true);
  assert.equal(neededInMilestone(task("T4",{T2:{}}),late,area),true);
  assert.equal(neededInMilestone({policy,baselineCapture:true},late,area),false);
  assert.equal(neededInMilestone({policy,baselineCapture:true,refactorFinal:"/campaign"},late,[]),true);
  assert.equal(neededInMilestone({policy},late,area),true);
  assert.throws(()=>neededInMilestone({policy,refactor:{step:steps.T1}},late,area),/schedule/);
  assert.equal(coverageFor(area,[])[0].status,"NOT VERIFIED");
});

test("ineligible explicit requirements and missing first milestone fail before implementation",()=>{
  assert.throws(()=>validateCheckSchedule(policy,{...steps,T1:{...steps.T1,checks:["plan: ui flow"]}}),/T1.*ui flow.*T2/);
  assert.throws(()=>validateCheckSchedule(policy,{...steps,T4:{...steps.T4,checks:["plan: ui flow"]}}),/T4.*ui flow.*T2/);
  assert.throws(()=>validateCheckSchedule({checks:[{...late,eligibleFrom:"T9"}]},steps),/ui flow.*T9/);
  validatePolicy(policy,["Standard"],{});
  assert.throws(()=>validatePolicy({checks:[{...late,type:"artifact"}]},["Standard"],{}),/eligibleFrom/);
  assert.throws(()=>validatePolicy({checks:[{...late,eligibleFrom:"today"}]},["Standard"],{}),/eligibleFrom/);
  assert.throws(()=>validatePolicy({checks:[{...late,scope:undefined}]},["Standard"],{}),/eligibleFrom/);
  const base={name:"normal",type:"functional",scope:["."],argv:["cargo","test","--lib"],testGroup:"split",
    expectedSkipped:["flow"],eligibleFrom:"T2"};
  const audit={name:"audit",type:"functional",scope:["."],argv:["cargo","test","--lib","--","--ignored"],
    testGroup:"split",verifiesSkipped:["flow"],eligibleFrom:"T3"};
  assert.throws(()=>validatePolicy({checks:[base,audit]},["Standard"],{}),/split test group/);
  validatePolicy({checks:[base,{...audit,eligibleFrom:"T2"}]},["Standard"],{});
});


test("real Cargo campaign defers missing test target and executes full final suite", async t=>{
  const {execFileSync,spawnSync}=await import("node:child_process");
  if(spawnSync("cargo",["--version"]).status!==0)return t.skip("Cargo unavailable");
  const {mkdtemp,mkdir,writeFile,readFile,rm}=await import("node:fs/promises");
  const {tmpdir}=await import("node:os");
  const {join}=await import("node:path");
  const {startRefactor,bindMilestone,completeMilestone,finalRefactorTask}=await import("../plugins/deadlion/omp/refactor.mjs");
  const {activateMilestone}=await import("../plugins/deadlion/omp/refactor-state.mjs");
  const root=await mkdtemp(join(tmpdir(),"dl-scheduled-cargo-")),cwd=join(root,"repo"),policyPath=join(root,"policy.json");
  const old=Object.fromEntries(["XDG_STATE_HOME","DL_ENGINEERING_POLICY"].map(k=>[k,process.env[k]]));
  t.after(async()=>{
    for(const [k,v] of Object.entries(old))if(v===undefined)delete process.env[k];else process.env[k]=v;
    await rm(root,{recursive:true,force:true});
  });
  await mkdir(cwd);
  process.env.XDG_STATE_HOME=join(root,"state");
  process.env.DL_ENGINEERING_POLICY=policyPath;
  const ctx={cwd,sessionManager:{getSessionId:()=>"schedule-fixture"}};
  await writeFile(join(cwd,"Cargo.toml"),'[workspace]\nmembers=["crates/core","crates/front"]\nresolver="2"\n');
  await writeFile(join(cwd,".gitignore"),"target/\n");
  for(const [folder,pkg] of [["core","core_lib"],["front","front"]]){
    const dir=join(cwd,"crates",folder);
    await mkdir(join(dir,"src"),{recursive:true});
    await writeFile(join(dir,"Cargo.toml"),'[package]\nname="'+pkg+'"\nversion="0.1.0"\nedition="2021"\n');
    await writeFile(join(dir,"src/lib.rs"),"pub fn value() -> u32 { 42 }\n#[cfg(test)] mod tests { #[test] fn unit(){ assert_eq!(super::value(),42); } }\n");
  }
  execFileSync("cargo",["generate-lockfile","--offline"],{cwd,stdio:"ignore"});
  const latePath="crates/front/tests/ui_flow.rs";
  const scheduled={checks:[
    {name:"workspace build",type:"functional",scope:["."],argv:["cargo","test","--locked","--offline","--workspace","--lib"]},
    {name:"ui flow",type:"invariant",eligibleFrom:"T2",scope:[latePath],
      argv:["cargo","test","--locked","--offline","-p","front","--test","ui_flow"],invariants:["flow"]}
  ]};
  await writeFile(policyPath,JSON.stringify(scheduled));
  await writeFile(join(cwd,"plan.md"),"Status: approved\n\n### T1: Lockfile\nFiles: Cargo.lock\nDepends: —\nChange: Refresh metadata\nTest: Workspace suite\nVerify: Workspace suite\nRequired: plan: workspace build\n\n### T2: Flow\nFiles: "+latePath+"\nDepends: T1\nChange: Add invariant target\nTest: Flow\nVerify: Flow\nRequired: plan: ui flow\n");
  const git=(...args)=>execFileSync("git",["-C",cwd,"-c","user.name=Fixture","-c","user.email=fixture@example.invalid",...args]);
  git("init","-q");git("add",".");git("commit","-qm","initial");
  const baseline=await openTask(ctx,"Capture engineering baseline.");
  baseline.baselineCapture=true;
  const initial=await verify(baseline,undefined,Infinity);
  const initialEvidence=await read(initial.receipt);
  assert.equal(initialEvidence.checks.find(c=>c.name==="plan: workspace build")?.status,"PASS",JSON.stringify(initialEvidence.checks));
  assert.ok(!initialEvidence.checks.some(c=>c.name==="plan: ui flow"));
  await startRefactor(ctx,"plan.md",baseline,initial.receipt);
  async function milestone(id){
    const task=await openTask(ctx,"Implement milestone "+id);
    task.refactor=await bindMilestone(ctx,id,task);
    await activateMilestone(ctx,task);
    return task;
  }
  const first=await milestone("T1");
  const lock=join(cwd,"Cargo.lock");
  await writeFile(lock,(await readFile(lock,"utf8"))+"\n# reviewed metadata\n");
  const one=await verify(first,undefined,Infinity);
  const e1=await read(one.receipt);
  assert.equal(one.status,"PASS",JSON.stringify(e1.checks));
  assert.ok(!e1.checks.some(c=>c.name==="plan: ui flow"));
  await completeMilestone(first,one);
  const second=await milestone("T2");
  await mkdir(join(cwd,"crates/front/tests"),{recursive:true});
  await writeFile(join(cwd,latePath),"#[test]\nfn flow(){ assert_eq!(front::value(),42); }\n");
  const two=await verify(second,undefined,Infinity);
  const e2=await read(two.receipt);
  assert.equal(two.status,"PASS",JSON.stringify(e2.checks));
  assert.equal(e2.checks.find(c=>c.name==="plan: ui flow")?.status,"PASS",JSON.stringify(e2.checks));
  await completeMilestone(second,two);
  const final=await finalRefactorTask(ctx);
  const result=await verify(final,undefined,Infinity);
  const evidence=await read(result.receipt);
  assert.equal(result.status,"PASS",JSON.stringify(evidence.checks));
  for(const name of ["plan: workspace build","plan: ui flow"])
    assert.equal(evidence.checks.find(c=>c.name===name)?.status,"PASS",JSON.stringify(evidence.checks));
});
