import { spawn } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withScratch, reapScratch } from "../plugins/deadlion/omp/scratch.mjs";
import { execute } from "../plugins/deadlion/omp/process.mjs";
test("owned scratch is reclaimed after timed-out process; unrelated files survive", async t => {
  const root = await mkdtemp(join(tmpdir(), "dl-scratch-test-"));
  t.after(() => rm(root, {recursive:true,force:true}));
  await writeFile(join(root,"unrelated"),"keep");
  await assert.rejects(withScratch(scratch => execute(["python3","-c","import time; time.sleep(10)"],
    {scratch,env:{...process.env,TMPDIR:scratch.directory},timeout:100}),root), /timeout/);
  assert.deepEqual(await readdir(root),["unrelated"]);
});

test("owner SIGKILL terminates scratch supervisor and next owner reaps the directory", async t => {
  const root = await mkdtemp(join(tmpdir(),"dl-scratch-orphan-"));
  const ready = join(root,"ready");
  const scratchURL = new URL("../plugins/deadlion/omp/scratch.mjs",import.meta.url).href;
  const processURL = new URL("../plugins/deadlion/omp/process.mjs",import.meta.url).href;
  const source = `import {withScratch} from ${JSON.stringify(scratchURL)};
    import {execute} from ${JSON.stringify(processURL)};
    await withScratch(scratch=>execute(["python3","-c","import pathlib,time; pathlib.Path("+
    JSON.stringify(${JSON.stringify(ready)})+").write_text('ready'); time.sleep(120)"],
    {scratch,env:{...process.env,TMPDIR:scratch.directory},timeout:130000}),${JSON.stringify(root)});`;
  const child = spawn(process.execPath,["--input-type=module","-e",source],{stdio:"ignore"});
  const closed = once(child,"close");
  t.after(async()=>{try{child.kill("SIGKILL");}catch{} await closed; await rm(root,{recursive:true,force:true});});
  for(let i=0;i<100;i++){
    if(await readFile(ready,"utf8").catch(()=>null)==="ready")break;
    await new Promise(resolve=>setTimeout(resolve,30));
  }
  assert.equal(await readFile(ready,"utf8"),"ready");
  assert.ok((await readdir(root)).some(name=>name.startsWith("job-")));
  child.kill("SIGKILL");
  await closed;
  for(let i=0;i<100;i++){
    await reapScratch(root);
    if(!(await readdir(root)).some(name=>name.startsWith("job-")))break;
    await new Promise(resolve=>setTimeout(resolve,30));
  }
  assert.deepEqual(await readdir(root),["ready"]);
});


test("pre-publication crash leaves only identifiable staging, never unknown files",async t=>{
  const root=await mkdtemp(join(tmpdir(),"dl-scratch-init-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const boot=(await readFile("/proc/sys/kernel/random/boot_id","utf8")).trim();
  const stat=await readFile("/proc/self/stat","utf8");
  const start=stat.slice(stat.lastIndexOf(")")+2).split(" ")[19];
  const live="init-"+process.pid+"-"+start+"-"+boot+"-12345678-1234-1234-1234-123456789abc";
  const dead="init-"+process.pid+"-0-"+boot+"-12345678-1234-1234-1234-123456789abd";
  for(const name of [live,dead,"unrelated","job-abcdef"])await mkdir(join(root,name),{mode:0o700});
  await writeFile(join(root,dead,"partial"),"unpublished scratch");
  await reapScratch(root);
  assert.deepEqual((await readdir(root)).sort(),[live,"unrelated","job-abcdef"].sort());
});

test("repeated timed out scratch checks do not accumulate checkout copies",async t=>{
  const root=await mkdtemp(join(tmpdir(),"dl-scratch-repeat-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(join(root,"unrelated"),"keep");
  for(let i=0;i<3;i++){
    await assert.rejects(withScratch(scratch=>execute(["python3","-c",
      "import pathlib,time; pathlib.Path('copy').write_bytes(b'x'*1048576); time.sleep(20)"],
      {scratch,cwd:scratch.directory,timeout:250}),root),/timeout/);
    await reapScratch(root);
    assert.deepEqual(await readdir(root),["unrelated"]);
  }
});


test("timeout and SIGKILL of the evaluator drain detached descendants",async t=>{
  const root=await mkdtemp(join(tmpdir(),"dl-scratch-detached-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const pidfile=join(root,"pids");
  const alive=async pid=>{
    const row=await readFile("/proc/"+pid+"/stat","utf8").catch(()=>null);
    return row&&!["Z","X","x"].includes(row.slice(row.lastIndexOf(")")+2).split(" ")[0]);
  };
  for(const mode of ["timeout","evaluator-term","evaluator-kill"]){
    await assert.rejects(withScratch(async scratch=>{
      const program=[
        "import os,subprocess,sys,time,pathlib",
        "child=subprocess.Popen([sys.executable,'-c','import time; time.sleep(120)'],start_new_session=True)",
        "pathlib.Path("+JSON.stringify(pidfile)+").write_text(str(os.getpid())+' '+str(child.pid))",
        "time.sleep(120)"
      ].join("\n");
      const promise=execute(["python3","-c",program],{scratch,timeout:mode==="timeout"?1000:8000});
      // Register rejection before checking external process state.
      promise.catch(()=>{});
      let ids;
      for(let i=0;i<100;i++){
        const value=await readFile(pidfile,"utf8").catch(()=>null);
        if(value){ids=value.split(" ").map(Number);break;}
        await new Promise(resolve=>setTimeout(resolve,20));
      }
      assert.ok(ids);
      if(mode==="evaluator-kill")process.kill(ids[0],"SIGKILL");
      if(mode==="evaluator-term")process.kill(ids[0],"SIGTERM");
      try {
        const result=await promise;
        if(result.code!==0)throw Error("evaluator exited "+result.code);
      } finally {
        for(let i=0;i<100&&(await alive(ids[1]));i++)await new Promise(r=>setTimeout(r,20));
        assert.ok(!await alive(ids[1]),"detached evaluator child survived");
      }
    },root),/timeout|evaluator exited/);
    await rm(pidfile,{force:true});
    assert.deepEqual(await readdir(root),[]);
  }
});
