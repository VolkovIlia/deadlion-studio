import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { effectivePolicy, openTask, read } from "../plugins/deadlion/omp/evidence.mjs";
import { reviseArtifactPolicy } from "../plugins/deadlion/omp/policy-revision.mjs";
import { verify } from "../plugins/deadlion/omp/gate.mjs";

test("operator adds executable metadata checks in the existing mission", async t => {
  const root = await mkdtemp(join(tmpdir(),"dl-artifact-policy-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const cwd = join(root,"checkout");
  await mkdir(join(cwd,".deadlion"),{recursive:true});
  await mkdir(join(cwd,"reports/uiux"),{recursive:true});
  const env = Object.fromEntries(["XDG_STATE_HOME","DL_ENGINEERING_POLICY"].map(key=>[key,process.env[key]]));
  t.after(()=>{for(const [key,value] of Object.entries(env)) {
    if(value===undefined) delete process.env[key]; else process.env[key]=value;
  }});
  process.env.XDG_STATE_HOME = join(root,"state");
  delete process.env.DL_ENGINEERING_POLICY;
  const manifest = "MANIFEST.sha256", acceptance = "reports/uiux/acceptance.json";
  const checker = join(root,"check.py");
  await writeFile(checker,
    "from pathlib import Path\nimport hashlib,json,sys\n"+
    "if sys.argv[1]=='manifest':\n"+
    "    assert Path('MANIFEST.sha256').read_text() == hashlib.sha256(Path('payload').read_bytes()).hexdigest()+'  payload\\n'\n"+
    "else:\n"+
    "    record=json.loads(Path('reports/uiux/acceptance.json').read_text())\n"+
    "    proof=json.loads(Path(sys.argv[2]).read_text())\n"+
    "    assert record=={'automated':proof['status'],'hardware':'NOT_RUN'} and proof['status']=='PASS' and proof['exitCode']==0\n");
  const proof = join(root,"independent.json");
  const result = execFileSync("python3",["-c","assert 2+2==4; print('PASS')"],{encoding:"utf8"}).trim();
  await writeFile(proof,JSON.stringify({status:result,exitCode:0}));
  await writeFile(join(cwd,"payload"),"fixed approved payload");
  await writeFile(join(cwd,manifest),"old\n");
  await writeFile(join(cwd,acceptance),'{"automated":"NOT_RUN","hardware":"NOT_RUN"}');
  // This unapproved file must never be treated as an effective policy.
  await writeFile(join(cwd,".deadlion/policy.json"),'{"checks":[{"name":"unapproved","argv":["false"]}]}');
  const git=(...args)=>execFileSync("git",["-C",cwd,"-c","user.name=fixture","-c","user.email=fixture@test",...args]);
  git("init","-q");git("add",".");git("commit","-qm","baseline");
  const task=await openTask({cwd},"Update verification artifacts.");
  const baseline=await readFile(join(task.directory,"baseline.json"));
  const id=task.id, base=task.baselineHash, deadline=task.deadline;
  assert.equal((await effectivePolicy(task)).projectPolicy.status,"INACTIVE");
  assert.deepEqual(task.policy,{});
  await writeFile(join(cwd,manifest),"stale\n");
  await writeFile(join(cwd,acceptance),'{"automated":"PASS","hardware":"PASS"}');
  const before=await verify(task,undefined,Infinity);
  assert.notEqual(before.status,"PASS");
  const prior=await readFile(before.receipt);
  task.last=before;
  const additions=[
    {name:"manifest integrity",type:"artifact",scope:[manifest],requirement:"SHA256 matches tracked payload",argv:["python3",checker,"manifest"]},
    {name:"acceptance integrity",type:"artifact",scope:[acceptance],requirement:"Only independent execution is PASS; hardware remains NOT_RUN",argv:["python3",checker,"acceptance",proof]}
  ];
  const bad={...additions[0],name:"missing",argv:["deadlion-nonexistent-executable"]};
  await assert.rejects(reviseArtifactPolicy(task,"propose "+JSON.stringify([bad])),/installed and pinned/);
  const propose=()=>reviseArtifactPolicy(task,"propose "+JSON.stringify(additions)).then(JSON.parse);
  const first=await propose();
  await writeFile(checker,(await readFile(checker,"utf8"))+"\n# changed after proposal\n");
  await assert.rejects(reviseArtifactPolicy(task,"approve "+first.challenge),/inputs changed/);
  const proposal=await propose();
  await assert.rejects(reviseArtifactPolicy(task,"approve "+"0".repeat(64)),/stale/);
  await reviseArtifactPolicy(task,"approve "+proposal.challenge);
  assert.equal(task.id,id);assert.equal(task.baselineHash,base);assert.equal(task.deadline,deadline);
  assert.deepEqual(await readFile(join(task.directory,"baseline.json")),baseline);
  assert.deepEqual(await readFile(before.receipt),prior);
  const failed=await verify(task,undefined,Infinity);
  const failedEvidence=await read(failed.receipt);
  assert.equal(failedEvidence.checks.find(c=>c.name==="plan: manifest integrity").status,"FAIL");
  assert.equal(failedEvidence.checks.find(c=>c.name==="plan: acceptance integrity").status,"FAIL");
  const hash=execFileSync("python3",["-c","import hashlib;print(hashlib.sha256(open('payload','rb').read()).hexdigest())"],{cwd,encoding:"utf8"}).trim();
  await writeFile(join(cwd,manifest),hash+"  payload\n");
  await writeFile(join(cwd,acceptance),'{"automated":"PASS","hardware":"NOT_RUN"}');
  const verified=await verify(task,undefined,Infinity);
  const evidence=await read(verified.receipt);
  assert.equal(verified.status,"PASS",JSON.stringify(evidence.checks));
  assert.equal(evidence.task,id);assert.equal(evidence.baselineHash,base);
  assert.equal(evidence.effectivePolicy.projectPolicy.status,"INACTIVE");
  assert.equal(evidence.effectivePolicy.revisions,1);
  assert.ok(evidence.receiptScope.changedPaths.includes(manifest));
  assert.ok(evidence.receiptScope.changedPaths.includes(acceptance));
});
