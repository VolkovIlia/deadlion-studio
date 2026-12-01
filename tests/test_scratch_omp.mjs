import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withScratch } from "../plugins/deadlion/omp/scratch.mjs";
import { execute } from "../plugins/deadlion/omp/process.mjs";
test("owned scratch is reclaimed after timed-out process; unrelated files survive", async t => {
  const root = await mkdtemp(join(tmpdir(), "dl-scratch-test-"));
  t.after(() => rm(root, {recursive:true,force:true}));
  await writeFile(join(root,"unrelated"),"keep");
  await assert.rejects(withScratch(scratch => execute(["python3","-c","import time; time.sleep(10)"],
    {scratch,env:{...process.env,TMPDIR:scratch.directory},timeout:100}),root), /timeout/);
  assert.deepEqual(await readdir(root),["unrelated"]);
});
