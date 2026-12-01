import { spawn } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readdir, rm, writeFile, readFile } from "node:fs/promises";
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
