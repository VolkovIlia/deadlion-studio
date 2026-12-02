import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openTask, read, validatePolicy } from "../plugins/deadlion/omp/evidence.mjs";
import { verify, escalateAlgorithmic, algorithmicDisposition, algorithmicCoverage, strictSymbolicCoverage, bindInvariantEvidence } from "../plugins/deadlion/omp/gate.mjs";
import { testResult } from "../plugins/deadlion/omp/test-result.mjs";
import { capEvidence } from "../plugins/deadlion/omp/complexity-review.mjs";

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
  assert.equal(algorithmicDisposition(task,"NOT APPLICABLE",[generic])[0].status,"NOT VERIFIED");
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
  assert.equal(algorithmicCoverage(result,step).reviewedGrowth,false,"legacy policy cannot waive risk");
  step.complexityReview.capCheck="bounds";
  step.complexityReview.capInvariants=["at_cap","reject_above_cap"];
  assert.throws(()=>validatePolicy({checks:[step]},["Standard","Performance"],{"algo.py":{}}),/input-cap/);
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


test("storage finding requires independent peak-memory measurement, not just work",()=>{
  const {step,result,evidence,scaling}=gridReview();
  const task=route({resource:"memory",coupledDimensions:["n","m"]});
  step.findings=[task.route.algorithmic[0].id];
  const decide=()=>algorithmicDisposition(task,"NOT APPLICABLE",
    [{status:"PASS",coverage:algorithmicCoverage(result,step)},evidence]);
  assert.equal(decide()[0].status,"NOT VERIFIED");
  for(const row of scaling.rows) row.peak_rss_kib=row.instructions;
  for(const list of [scaling.settings.requirements,scaling.settings.growth_limits,scaling.checks])
    list.push(...list.map(entry=>({...entry,metric:"peak_rss_kib"})));
  assert.deepEqual(decide(),[]);
  delete scaling.rows[0].instructions;
  assert.equal(decide()[0].status,"NOT VERIFIED","memory alone does not bound work");
});

function gridReview() {
  const values=[1,2,4,8], axes={n:values,m:values};
  const choice="candidate", distribution="uniform";
  const points=values.flatMap(n=>values.map(m=>({n,m})));
  const requirements=[{implementation:choice,metric:"instructions",max:128}];
  const growth_limits=[];
  for(const dim of ["n","m"]) for(const p of points.filter(p=>p[dim]===8))
    growth_limits.push({implementation:choice,metric:"instructions",from:{...p,[dim]:1},to:p,max_ratio:8});
  const checks=[
    ...points.map(p=>({...requirements[0],distribution,point:[p.n,p.m],status:"VERIFIED",interval:[1,128]})),
    ...growth_limits.map(l=>({...l,distribution,status:"VERIFIED",interval:[1,8]}))
  ];
  const scaling={status:"MEASURED",correctness:"VERIFIED",complete:true,choice,
    settings:{dimensions:axes,distributions:[distribution],requirements,growth_limits,design:"grid"},
    rows:points.map(dimensions=>({implementation:choice,distribution,dimensions,phase:"confirmation",instructions:dimensions.n*dimensions.m})),
    checks};
  const task=route({coupledDimensions:["n","m"]}), id=task.route.algorithmic[0].id;
  const review={kind:"bounded-multi-axis",maxInputs:{n:8,m:8},reason:"operator review",
    capCheck:"bounds",capInvariants:["test_at_cap","test_above_cap"]};
  const step={type:"algorithmic",name:"growth",scope:["algo.py"],findings:[id],dimension:"n",
    argv:["dl-perf-gate"],complexityReview:review};
  const cap={name:"bounds",type:"invariant",scope:["algo.py"],invariants:review.capInvariants,argv:["pytest","-q"]};
  const result={status:"PASS",coverage:{paths:["algo.py"]},data:{status:"VERIFIED",scaling}};
  const evidence={name:"plan: bounds",status:"PASS",data:{code:0},coverage:{type:"functional",paths:["algo.py"],
    invariants:review.capInvariants,execution:{passedNames:review.capInvariants,passed:2,incomplete:false}}};
  return {task,step,cap,result,evidence,scaling};
}

test("multi-axis review requires every confirmation point, every slice and exact independent cap evidence",()=>{
  const {task,step,cap,result,evidence,scaling}=gridReview();
  validatePolicy({checks:[step,cap]},["Standard","Performance"],{"algo.py":{}});
  assert.throws(()=>validatePolicy({checks:[step]},["Standard","Performance"],{"algo.py":{}}),/input-cap/);
  const review=algorithmicCoverage(result,step);
  assert.equal(review.reviewedGrowth,true);
  assert.deepEqual(review.reviewedAxes,["n","m"]);
  const accepted={status:"PASS",coverage:review};
  assert.equal(algorithmicDisposition(task,"NOT APPLICABLE",[accepted])[0].status,"NOT VERIFIED");
  assert.equal(algorithmicDisposition(task,"NOT APPLICABLE",[accepted,evidence]).length,0);
  evidence.coverage.execution.passedNames=["test_at_cap"];
  assert.equal(algorithmicDisposition(task,"NOT APPLICABLE",[accepted,evidence])[0].status,"NOT VERIFIED");
  const row=scaling.rows.pop();
  assert.equal(algorithmicCoverage(result,step).reviewedGrowth,false);
  scaling.rows.push(row);
  scaling.checks.pop();
  assert.equal(algorithmicCoverage(result,step).reviewedGrowth,false);
});

test("real gate accepts restricted memo proof but refuses exponential storage even when oracle passes",async t=>{
  const root=await mkdtemp(join(tmpdir(),"dl-state-space-")),cwd=join(root,"repo"),policy=join(root,"policy.json");
  const old=Object.fromEntries(["XDG_STATE_HOME","DL_ENGINEERING_POLICY"].map(k=>[k,process.env[k]]));
  t.after(async()=>{for(const [k,v] of Object.entries(old)){if(v===undefined)delete process.env[k];else process.env[k]=v;}
    await rm(root,{recursive:true,force:true});});
  await mkdir(cwd);
  process.env.XDG_STATE_HOME=join(root,"state");
  process.env.DL_ENGINEERING_POLICY=policy;
  const path=join(cwd,"algo.py");
  const linear="def f(n):\n    a,b=0,1\n    for _ in range(n): a,b=b,a+b\n    return a\n";
  await writeFile(path,linear);
  await writeFile(join(cwd,"oracle.py"),"from algo import f\nassert [f(i) for i in range(8)]==[0,1,1,2,3,5,8,13]\n");
  const git=(...args)=>execFileSync("git",["-C",cwd,"-c","user.name=fixture","-c","user.email=fixture@test",...args]);
  git("init","-q");git("add",".");git("commit","-qm","baseline");
  await writeFile(policy,JSON.stringify({tests:["python3","-B","oracle.py"],testsScope:["algo.py"],protectedPaths:["oracle.py"]}));
  const task=await openTask({cwd},"Implement the requested edit.");
  const memo="from functools import cache\n@cache\ndef f(n):\n    if n<2: return n\n    return f(n-1)+f(n-2)\n";
  await writeFile(path,memo);
  const good=await verify(task,undefined,Infinity);
  const evidence=await read(good.receipt);
  assert.equal(good.status,"PASS",JSON.stringify(evidence.checks));
  assert.ok(evidence.checks.find(c=>c.name==="dl-analyze").data.complexity_models.some(m=>m.cacheKind==="functools.cache"));
  await writeFile(path,linear.replace("    a,b=0,1","    unused=[0]*(2**n)\n    a,b=0,1"));
  const bad=await verify(task,undefined,Infinity);
  const rejected=await read(bad.receipt);
  assert.equal(rejected.checks.find(c=>c.name==="functional tests")?.status,"PASS");
  assert.ok(rejected.checks.some(c=>c.name.startsWith("algorithmic disposition ")&&c.status==="NOT VERIFIED"&&c.risk?.growth.resource==="memory"));
  assert.notEqual(bad.status,"PASS");
});


test("approved cap tests use real named pytest evidence, not a count or quiet output",async t=>{
  const root=await mkdtemp(join(tmpdir(),"dl-runtime-cap-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const argv=["python3","-m","pytest","-vv","-p","no:cacheprovider","test_bounds.py"];
  const invariants=["test_bounds.py::test_at_cap","test_bounds.py::test_above_cap"];
  const step={name:"bounds",type:"invariant",scope:["algo.py"],invariants,argv};
  const review={kind:"bounded-multi-axis",maxInputs:{n:8,m:8},reason:"operator review",
    capCheck:step.name,capInvariants:invariants};
  await writeFile(join(root,"algo.py"),"def f(n,m):\n if not 0<=n<=8 or not 0<=m<=8: raise ValueError('cap')\n return n*m\n");
  await writeFile(join(root,"test_bounds.py"),
    "import pytest\nfrom algo import f\ndef test_at_cap(): assert f(8,8)==64\n"+
    "def test_above_cap():\n for args in [(9,8),(8,9)]:\n  with pytest.raises(ValueError): f(*args)\n");
  const output=execFileSync(argv[0],argv.slice(1),{cwd:root,encoding:"utf8"});
  const stats=testResult(argv,output,true);
  assert.deepEqual(stats.passedNames,invariants,output);
  const check={name:"plan: bounds",status:"PASS",data:{code:0}};
  bindInvariantEvidence(check,step,stats);
  assert.equal(check.status,"PASS");
  assert.ok(capEvidence(review,["algo.py"],[check]));
  const quiet=testResult(argv,"2 passed in 0.1s",true);
  bindInvariantEvidence(check,step,quiet);
  assert.equal(check.status,"NOT VERIFIED");
  assert.equal(capEvidence(review,["algo.py"],[check]),false);
});

test("single-axis exponential candidate needs both executed boundaries and every approved coordinate",async t=>{
  const root=await mkdtemp(join(tmpdir(),"dl-single-cap-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const argv=["python3","-m","pytest","-vv","-p","no:cacheprovider","test_api.py"];
  const names=["test_api.py::test_max","test_api.py::test_reject_next"];
  const cap={type:"invariant",name:"boundary",scope:["algo.py"],invariants:names,argv};
  await writeFile(join(root,"algo.py"),"def fib(n):\n if n>12: raise ValueError('cap')\n if n<2: return n\n return fib(n-1)+fib(n-2)\n");
  await writeFile(join(root,"test_api.py"),"import pytest\nfrom algo import fib\n"+
    "def test_max(): assert fib(12)==144\ndef test_reject_next():\n with pytest.raises(ValueError): fib(13)\n");
  const run=(args)=>testResult(args,execFileSync(args[0],args.slice(1),{cwd:root,encoding:"utf8"}),true);
  const task=route(), risk=task.route.algorithmic[0], dimension="n", coordinates=[1,2,4,8,12];
  const review={kind:"bounded-workload",maxInput:12,reason:"API enforces fib argument",capCheck:cap.name,capInvariants:names};
  const step={type:"algorithmic",name:"cost",scope:cap.scope,findings:[risk.id],dimension,argv:["dl-perf-gate"],complexityReview:review};
  const validate=r=>validatePolicy({checks:[{...step,complexityReview:r},cap]},["Standard","Performance"],{"algo.py":{}});
  validate(review);
  for(const capInvariants of [[names[0]],[names[0],names[0]],["unknown",names[1]]])
    assert.throws(()=>validate({...review,capInvariants}),/input-cap/);
  const common={implementation:"fib",metric:"instructions"},distribution="uniform";
  const limit={...common,from:{n:1},to:{n:12},max_ratio:400},req={...common,max:100000};
  const scaling={choice:"fib",complete:true,status:"MEASURED",correctness:"VERIFIED",
    settings:{dimensions:{n:coordinates},distributions:[distribution],requirements:[req],growth_limits:[limit]},
    checks:[{...limit,distribution,status:"VERIFIED",interval:[200,300]},
      {...req,distribution,point:[12],status:"VERIFIED",interval:[1000,2000]}],
    rows:coordinates.map(n=>({implementation:"fib",phase:"confirmation",distribution,dimensions:{n},instructions:n*100}))};
  const result={status:"PASS",coverage:{paths:cap.scope},data:{status:"VERIFIED",scaling}};
  const check={name:"plan: boundary",status:"PASS",data:{code:0}};
  const decide=(...checks)=>algorithmicDisposition(task,"NOT APPLICABLE",
    [{status:"PASS",coverage:algorithmicCoverage(result,step)},...checks]);
  assert.equal(decide()[0].status,"NOT VERIFIED");
  bindInvariantEvidence(check,cap,run(argv));
  assert.deepEqual(decide(check),[]);
  const subset={name:check.name,status:"PASS",data:{code:0}};
  bindInvariantEvidence(subset,cap,run([...argv.slice(0,-1),names[0]]));
  assert.equal(decide(subset)[0].status,"NOT VERIFIED");
  scaling.rows.splice(2,1);
  assert.equal(decide(check)[0].status,"NOT VERIFIED","four points do not replace the missing approved point");
});
