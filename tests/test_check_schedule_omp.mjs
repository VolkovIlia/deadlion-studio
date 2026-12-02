import test from "node:test";
import assert from "node:assert/strict";
import { changedArea, coverageFor } from "../plugins/deadlion/omp/coverage.mjs";
import { neededInMilestone } from "../plugins/deadlion/omp/gate.mjs";
import { validatePolicy } from "../plugins/deadlion/omp/evidence.mjs";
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
