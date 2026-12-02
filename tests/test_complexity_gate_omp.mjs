import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openTask, read, validatePolicy } from "../plugins/deadlion/omp/evidence.mjs";
import { verify, escalateAlgorithmic, algorithmicDisposition, algorithmicCoverage, strictSymbolicCoverage } from "../plugins/deadlion/omp/gate.mjs";

test("correct exponential Python candidate cannot pass Standard verification; linear repair can", async t => {
  const root = await mkdtemp(join(tmpdir(), "dl-complexity-gate-"));
  const cwd = join(root, "repo"), policy = join(root, "policy.json");
  const old = Object.fromEntries(["XDG_STATE_HOME", "DL_ENGINEERING_POLICY"].map(k => [k, process.env[k]]));
  t.after(async () => {
    for (const [k,v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    await rm(root,{recursive:true,force:true});
  });
  await mkdir(cwd);
  process.env.XDG_STATE_HOME = join(root,"state");
  process.env.DL_ENGINEERING_POLICY = policy;
  const path = join(cwd,"algo.py");
  const linear = "def fib(n):\n    a,b=0,1\n    for _ in range(n): a,b=b,a+b\n    return a\n";
  await writeFile(path, linear);
  await writeFile(join(cwd,"oracle.py"),
    "from algo import fib\nassert [fib(i) for i in range(9)] == [0,1,1,2,3,5,8,13,21]\n");
  const git=(...args)=>execFileSync("git",["-C",cwd,"-c","user.name=fixture","-c","user.email=fixture@test",...args]);
  git("init","-q"); git("add","."); git("commit","-qm","linear baseline");
  await writeFile(policy,JSON.stringify({tests:["python3","-B","oracle.py"],testsScope:["algo.py"],protectedPaths:["oracle.py"]}));
  const task = await openTask({cwd},"Implement the requested edit.");
  assert.equal(task.mode,"Standard");
  await writeFile(path,"def fib(n):\n    if n < 2: return n\n    return fib(n-1)+fib(n-2)\n");
  const rejected = await verify(task,undefined,Infinity);
  const evidence = await read(rejected.receipt);
  assert.equal(evidence.checks.find(c=>c.name==="functional tests")?.status,"PASS",JSON.stringify(evidence.checks));
  assert.equal(task.mode,"Performance");
  assert.ok(evidence.checks.some(c=>c.name.startsWith("algorithmic disposition ") &&
    c.status==="NOT VERIFIED" && c.risk.growth.reviewRequired===true),JSON.stringify(evidence.checks));
  assert.notEqual(rejected.status,"PASS");
  await writeFile(path,linear+"# repaired implementation\n");
  const accepted = await verify(task,undefined,Infinity);
  assert.equal(accepted.status,"PASS",JSON.stringify((await read(accepted.receipt)).checks));
});

const growth = {operation:"branching-recursion",dimension:"n",collection:"n",reviewRequired:true};
const area = [{path:"algo.py",component:"."}];
function route(extra={}) {
  const task={root:"/project",mode:"Standard",route:{mode:"Standard"}};
  const rows=[{file:"/project/algo.py",symbol:"f",line:1,rule:"dl-py-additive-branching",
    category:"algorithmic",evidenceLevel:"HEURISTIC",growth:{...growth,...extra}}];
  escalateAlgorithmic(task,[{name:"dl-analyze",data:{diagnostics:rows}}],area);
  return task;
}

test("a generic functional or scaling pass is not approval for high growth",()=>{
  const task=route();
  const id=task.route.algorithmic[0].id;
  const generic={status:"PASS",coverage:{type:"algorithmic",paths:["algo.py"],findings:[id],
    dimension:"n",resolution:"VERIFIED"}};
  assert.equal(algorithmicDisposition(task,"NOT APPLICABLE",[generic])[0].status,"NOT VERIFIED");
  generic.coverage.reviewedGrowth=true;
  assert.equal(algorithmicDisposition(task,"NOT APPLICABLE",[generic]).length,0);
  generic.coverage.dimension="m";
  assert.equal(algorithmicDisposition(task,"NOT APPLICABLE",[generic])[0].status,"NOT VERIFIED");
  const coupled=route({coupledDimensions:["n","m"]});
  generic.coverage.dimension="n";
  assert.equal(algorithmicDisposition(coupled,"NOT APPLICABLE",[generic])[0].status,"NOT VERIFIED");
});

test("bounded-workload review requires explicit policy and a real isolated sweep",()=>{
  const dim=[1,2,4,8];
  const limit={implementation:"candidate",metric:"wall_ns",from:{n:1},to:{n:8},max_ratio:8};
  const requirement={implementation:"candidate",metric:"wall_ns",max:20};
  const scaling={status:"MEASURED",correctness:"VERIFIED",complete:true,choice:"candidate",
    settings:{dimensions:{n:dim},distributions:["uniform"],growth_limits:[limit],requirements:[requirement]},
    rows:dim.map(n=>({phase:"confirmation",implementation:"candidate",distribution:"uniform",dimensions:{n},wall_ns:n})),
    checks:[{...limit,distribution:"uniform",status:"VERIFIED",interval:[7,8]},
      {...requirement,distribution:"uniform",point:[8],status:"VERIFIED",interval:[7,8]}]};
  const result={status:"PASS",coverage:{paths:["algo.py"]},data:{status:"VERIFIED",scaling}};
  const step={type:"algorithmic",name:"review",scope:["algo.py"],findings:["risk"],dimension:"n",
    argv:["dl-perf-gate"]};
  assert.equal(algorithmicCoverage(result,step).reviewedGrowth,false);
  step.complexityReview={kind:"bounded-workload",maxInput:8,reason:"Operator accepts only this tested range"};
  validatePolicy({checks:[step]},["Standard","Performance"],{"algo.py":{}});
  assert.equal(algorithmicCoverage(result,step).reviewedGrowth,true);
  const absolute = scaling.checks.pop();
  assert.equal(algorithmicCoverage(result,step).reviewedGrowth,false);
  scaling.checks.push(absolute);
  const ratio = limit.max_ratio;
  limit.max_ratio = 1e9;
  scaling.checks[0].max_ratio = limit.max_ratio;
  assert.equal(algorithmicCoverage(result,step).reviewedGrowth,false);
  limit.max_ratio = ratio;
  scaling.checks[0].max_ratio = ratio;
  scaling.rows.pop();
  assert.equal(algorithmicCoverage(result,step).reviewedGrowth,false);
  scaling.rows.push({phase:"exploration",implementation:"candidate",distribution:"uniform",dimensions:{n:8},wall_ns:8});
  assert.equal(algorithmicCoverage(result,step).reviewedGrowth,false);
  assert.throws(()=>validatePolicy({checks:[{...step,complexityReview:{kind:"bounded-workload",maxInput:8,reason:""}}]},
    ["Standard","Performance"],{"algo.py":{}}),/complexity review/);
});


test("a changed Python helper cannot hide branching recursion in an unchanged caller", async t => {
  const root = await mkdtemp(join(tmpdir(), "dl-complexity-cross-file-"));
  const cwd = join(root, "repo"), policy = join(root, "policy.json");
  const old = Object.fromEntries(["XDG_STATE_HOME", "DL_ENGINEERING_POLICY"].map(k => [k, process.env[k]]));
  t.after(async () => {
    for (const [k,v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    await rm(root,{recursive:true,force:true});
  });
  await mkdir(cwd);
  process.env.XDG_STATE_HOME = join(root,"state");
  process.env.DL_ENGINEERING_POLICY = policy;
  const entry = join(cwd,"entry.py"), helper = join(cwd,"helper.py");
  await writeFile(entry,"from helper import hop\ndef f(n):\n    if n < 2: return n\n    return hop(n-1)+hop(n-2)\n");
  const linear = "def hop(k):\n    a,b=0,1\n    for _ in range(k): a,b=b,a+b\n    return a\n";
  await writeFile(helper,linear);
  await writeFile(join(cwd,"oracle.py"),
    "from entry import f\nassert [f(i) for i in range(9)] == [0,1,1,2,3,5,8,13,21]\n");
  const git=(...args)=>execFileSync("git",["-C",cwd,"-c","user.name=fixture","-c","user.email=fixture@test",...args]);
  git("init","-q"); git("add","."); git("commit","-qm","nonrecursive helper");
  await writeFile(policy,JSON.stringify({tests:["python3","-B","oracle.py"],testsScope:["helper.py"],protectedPaths:["oracle.py"]}));
  const task = await openTask({cwd},"Implement the requested edit.");
  await writeFile(helper,"import entry\ndef hop(k):\n    return entry.f(k)\n");
  const rejected = await verify(task,undefined,Infinity);
  const evidence = await read(rejected.receipt);
  assert.equal(evidence.checks.find(c=>c.name==="functional tests")?.status,"PASS",JSON.stringify(evidence.checks));
  const risk = evidence.checks.find(c=>c.name.startsWith("algorithmic disposition ") &&
    c.risk?.rule==="dl-py-interprocedural-branching");
  assert.equal(risk?.status,"NOT VERIFIED",JSON.stringify(evidence.checks));
  assert.deepEqual([...risk.risk.paths].sort(),["entry.py","helper.py"]);
  assert.notEqual(rejected.status,"PASS");
  await writeFile(helper,linear+"# repaired implementation\n");
  const accepted = await verify(task,undefined,Infinity);
  assert.equal(accepted.status,"PASS",JSON.stringify((await read(accepted.receipt)).checks));
});


test("mixed symbolic recurrence missed by direct additive rule blocks the real gate", async t => {
  const root = await mkdtemp(join(tmpdir(), "dl-symbolic-gate-"));
  const cwd = join(root, "repo"), policy = join(root, "policy.json");
  const old = Object.fromEntries(["XDG_STATE_HOME", "DL_ENGINEERING_POLICY"].map(k => [k, process.env[k]]));
  t.after(async () => {
    for (const [k,v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    await rm(root,{recursive:true,force:true});
  });
  await mkdir(cwd);
  process.env.XDG_STATE_HOME = join(root,"state");
  process.env.DL_ENGINEERING_POLICY = policy;
  const path = join(cwd,"algo.py");
  const linear = "def f(n):\n    values=[1,1]\n    for i in range(2,n+1): values.append(values[i-1]+values[i//2])\n    return values[n]\n";
  await writeFile(path,linear);
  await writeFile(join(cwd,"oracle.py"),
    "from algo import f\nassert [f(i) for i in range(9)] == [1,1,2,3,5,7,10,13,18]\n");
  const git=(...args)=>execFileSync("git",["-C",cwd,"-c","user.name=fixture","-c","user.email=fixture@test",...args]);
  git("init","-q"); git("add","."); git("commit","-qm","dynamic programming baseline");
  await writeFile(policy,JSON.stringify({tests:["python3","-B","oracle.py"],testsScope:["algo.py"],protectedPaths:["oracle.py"]}));
  const task = await openTask({cwd},"Implement the requested edit.");
  await writeFile(path,"def f(n):\n    if n < 2: return 1\n    return f(n-1)+f(n//2)\n");
  const rejected = await verify(task,undefined,Infinity);
  const evidence = await read(rejected.receipt);
  assert.equal(evidence.checks.find(c=>c.name==="functional tests")?.status,"PASS",JSON.stringify(evidence.checks));
  const risk = evidence.checks.find(c=>c.name.startsWith("algorithmic disposition ") &&
    c.risk?.rule==="dl-py-symbolic-superpolynomial");
  assert.equal(risk?.status,"NOT VERIFIED",JSON.stringify(evidence.checks));
  assert.equal(risk.risk.growth.symbolic.family,"mixed");
  assert.notEqual(rejected.status,"PASS");
  await writeFile(path,linear+"# repaired implementation\n");
  const accepted = await verify(task,undefined,Infinity);
  assert.equal(accepted.status,"PASS",JSON.stringify((await read(accepted.receipt)).checks));
});


test("explicit strict symbolic scope fails closed on unsupported or missing coverage",()=>{
  const task={root:"/project",policy:{complexityStrictPaths:["src/a.py"]}};
  const sources=["/project/src/a.py","/project/src/b.py"];
  const data={checked_tools:["python-symbolic","python-complexity-graph"],
    symbolic_files:sources,complexity_models:[]};
  validatePolicy(task.policy,["Standard","Performance"],{});
  assert.equal(strictSymbolicCoverage(task,sources,data).status,"PASS");
  data.python_complexity_context_truncated=true;
  assert.equal(strictSymbolicCoverage(task,sources,data).status,"NOT VERIFIED");
  data.python_complexity_context_truncated=false;
  data.complexity_models=[{file:sources[0],symbol:"f",line:1,status:"UNSUPPORTED",reason:"unresolved call"}];
  assert.equal(strictSymbolicCoverage(task,sources,data).status,"NOT VERIFIED");
  data.complexity_models[0].status="SOLVED_MODEL";
  assert.equal(strictSymbolicCoverage(task,sources,data).status,"PASS");
  data.symbolic_files=[sources[1]];
  assert.equal(strictSymbolicCoverage(task,sources,data).status,"NOT VERIFIED");
  assert.equal(strictSymbolicCoverage(task,[sources[1]],data),undefined);
  assert.throws(()=>validatePolicy({complexityStrictPaths:["src/a.rs"]},["Standard"],{}),/Python/);
});
