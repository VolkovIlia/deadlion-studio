import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { nativeRustDiagnostics, boundRustReport, rustWorkspaceLoaded } from "../plugins/deadlion/omp/rust-diagnostics.mjs";

async function setup(t) {
  const root=await mkdtemp(join(tmpdir(),"dl-rust-pull-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const file=join(root,"lib.rs"),uri=pathToFileURL(file).href,text="fn main() {}\n";
  await writeFile(file,text);
  const client={cwd:root,status:"ready",openFiles:new Map(),activeProgressTokens:new Set(),requestId:1};
  const state={text,kind:"full",items:[],root,version:0};
  const config={command:"rust-analyzer"};
  const api={config:{getConfig:()=>({}),getServersForFile:()=>[["rust-analyzer",config]]},client:{
    getOrCreateClient:async()=>client,isRustAnalyzerClient:()=>true,foreignCheckout:async()=>undefined,
    reconcileOpenFilesFromDisk:async()=>{},syncContent:async(_c,_f,content)=>{
      state.text=content;client.openFiles.set(uri,{version:++state.version});
    },waitForProjectLoaded:async()=>{},supportsDocumentDiagnostics:()=>true,
    sendRequest:async(_c,method)=>{
      client.requestId++;
      if(method==="rust-analyzer/analyzerStatus")
        return "Workspaces:\nLoaded 1 packages across 1 workspace.\nWorkspace root folders: "+JSON.stringify([state.root+"/Cargo.toml"])+"\nAnalysis:\nCrates for file 1:\nCrate: fixture\n";
      if(method==="rust-analyzer/viewFileText")return state.text;
      if(state.beforeResponse)await state.beforeResponse();
      return {kind:state.kind,items:state.items};
    }
  }};
  return {root,file,client,state,api,run:(runtime="omp/19.4.0")=>nativeRustDiagnostics(root,file,undefined,runtime,api)};
}

test("native full pull binds exact document version and workspace; summary is insufficient",async t=>{
  const x=await setup(t);
  const clean=await x.run();
  assert.equal(clean.status,"PASS",clean.reason);
  assert.ok(boundRustReport(clean,x.root,x.file,"omp/19.4.0"));
  assert.equal(boundRustReport({...clean,freshness:undefined},x.root,x.file,"omp/19.4.0"),false);
  assert.equal(boundRustReport(clean,x.root+"/other",x.file,"omp/19.4.0"),false);
  x.state.items=[{severity:1,code:"E0308",message:"mismatched types",range:{start:{line:0,character:0},end:{line:0,character:1}}}];
  const error=await x.run();
  assert.equal(error.status,"FAIL");
  assert.match(error.output,/E0308/);
  assert.ok(error.freshness.documentVersion>clean.freshness.documentVersion);
});

test("ready pending, stale text, foreign workspace and non-full pulls fail closed",async t=>{
  const x=await setup(t);
  x.client.activeProgressTokens.add("indexing");
  assert.equal((await x.run()).status,"INCONCLUSIVE");
  x.client.activeProgressTokens.clear();
  x.state.root="/foreign";
  assert.equal((await x.run()).status,"INCONCLUSIVE");
  x.state.root=x.root;
  x.state.kind="unchanged";
  assert.equal((await x.run()).status,"INCONCLUSIVE");
  x.state.kind="full";
  x.state.beforeResponse=()=>{x.state.text="stale";};
  assert.equal((await x.run()).status,"INCONCLUSIVE");
  x.state.beforeResponse=()=>writeFile(x.file,"fn changed() {}\n");
  assert.equal((await x.run()).status,"INCONCLUSIVE");
  x.api.config.getServersForFile=()=>[["other",{command:"other"}]];
  assert.equal((await x.run()).status,"INCONCLUSIVE");
});


test("observed Rust Debug AbsPath workspace format is parsed without substring trust",()=>{
  const header='Workspaces:\nLoaded 28 packages across 1 workspace.\nWorkspace root folders: ';
  const tail='\nAnalysis:\nCrates for file 0:\nCrate: fixture(Crate(Id(480)))\n';
  assert.equal(rustWorkspaceLoaded(header+'[AbsPath("/tmp/fixture/Cargo.toml")]'+tail,"/tmp/fixture"),true);
  assert.equal(rustWorkspaceLoaded(header+'[AbsPath("/tmp/fixture-other/Cargo.toml")]'+tail,"/tmp/fixture"),false);
  assert.equal(rustWorkspaceLoaded(header+'[AbsPath("/tmp/fixture/Cargo.toml")]'+tail.replace("Crate: fixture(Crate(Id(480)))","Does not belong to any crate"),"/tmp/fixture"),false);
  assert.equal(rustWorkspaceLoaded(header+'[Other("/tmp/fixture/Cargo.toml")]'+tail,"/tmp/fixture"),false);
});

test("unknown future version uses the same capability and freshness contract",async t=>{
  const x=await setup(t);
  const report=await x.run("omp/99.0.0");
  assert.equal(report.status,"PASS",report.reason);
  assert.equal(report.freshness.runtime,"omp/99.0.0");
  assert.ok(boundRustReport(report,x.root,x.file,"omp/99.0.0"));
  assert.equal(boundRustReport(report,x.root,x.file,"omp/99.0.1"),false);
  assert.equal(boundRustReport({...report,freshness:{...report.freshness,schema:1}},x.root,x.file,"omp/99.0.0"),false);
});

test("incompatible new host is not silently treated as clean",async t=>{
  const x=await setup(t);
  delete x.api.client.sendRequest;
  const report=await x.run("omp/99.0.0");
  assert.equal(report.status,"INCONCLUSIVE");
  assert.equal(report.apiUnavailable,true);
  assert.match(report.reason,/client.sendRequest/);
  assert.equal((await x.run("unknown")).status,"INCONCLUSIVE");
});

test("a host with a missing request counter or nonadvancing identity fails closed",async t=>{
  const x=await setup(t);
  delete x.client.requestId;
  assert.equal((await x.run("omp/99.0.0")).status,"INCONCLUSIVE");
  x.client.requestId=1;
  const send=x.api.client.sendRequest;
  x.api.client.sendRequest=async(...args)=>{
    const id=x.client.requestId;
    const value=await send(...args);
    x.client.requestId=id;
    return value;
  };
  assert.equal((await x.run("omp/99.0.0")).status,"INCONCLUSIVE");
});
