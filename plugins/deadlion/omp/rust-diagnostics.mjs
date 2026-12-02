// OMP's native client owns transport, configuration, document versions and
// server lifecycle. No separate LSP connection is opened by this adapter.
import { readFile, realpath } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";

const hash = text => createHash("sha256").update(text).digest("hex");
const inside = (root,file) => {
  const name=relative(root,file);
  return Boolean(name && name!==".." && !name.startsWith("../") && !isAbsolute(name));
};
const adapter = "native-rust-document-pull-v2";
const runtimeIdentity = value => typeof value === "string" && /^omp\/\S+$/.test(value);

export function nativeRustCapabilities(api) {
  const required = {
    client: ["getOrCreateClient", "isRustAnalyzerClient", "foreignCheckout",
      "reconcileOpenFilesFromDisk", "syncContent", "waitForProjectLoaded",
      "supportsDocumentDiagnostics", "sendRequest"],
    config: ["getServersForFile", "getConfig"],
  };
  return Object.entries(required).flatMap(([group, names]) =>
    names.filter(name => typeof api?.[group]?.[name] !== "function").map(name => group + "." + name));
}

export function rustWorkspaceLoaded(status,root) {
  if(typeof status!=="string" || !/^Workspaces:/m.test(status) ||
      !/^Loaded [1-9]\d* packages? across [1-9]\d* workspaces?\./m.test(status) ||
      /Does not belong to any crate|not found in vfs|Analysis retrieval was cancelled/.test(status))
    return false;
  const roots=status.match(/^Workspace root folders: (\[.*\])$/m);
  if(!roots)return false;
  let folders;
  // Actual rust-analyzer prints its Rust Debug representation, e.g.
  // [AbsPath("/project/Cargo.toml")]. Accept only complete quoted path
  // entries, not a substring or arbitrary readiness text.
  try {folders=JSON.parse(roots[1].replace(/AbsPath\(("(?:(?:\\.)|[^"\\])*")\)/g,"$1"));}
  catch{return false;}
  return Array.isArray(folders) && folders.length>0 &&
    folders.some(path=>typeof path==="string" &&
      (path===root || path===resolve(root,"Cargo.toml") || inside(root,path))) &&
    /^Crates for file \d+:/m.test(status) && /^Crate: \S/m.test(status);
}

export function completeRustPull(report) {
  return report?.kind==="full" && Array.isArray(report.items) &&
    report.items.every(item=>typeof item?.message==="string" &&
      Number.isInteger(item.severity) && item.severity>=1 && item.severity<=4 &&
      item.range?.start && item.range?.end);
}

export function boundRustReport(report,workspace,file,runtime) {
  const proof=report?.freshness;
  return report?.source==="omp:rust-analyzer-pull" && report.server==="rust-analyzer" &&
    proof?.schema===2 && proof.adapter===adapter && runtimeIdentity(runtime) &&
    proof.runtime===runtime &&
    proof.workspace===workspace && proof.uri===pathToFileURL(file).href &&
    Number.isSafeInteger(proof.documentVersion) && proof.documentVersion>0 &&
    /^[a-f0-9]{64}$/.test(proof.textHash??"") && proof.reportKind==="full" &&
    proof.crateLoaded===true && proof.documentTextConfirmed===true &&
    proof.progressIdle===true && Number.isSafeInteger(proof.requestId) &&
    Number.isSafeInteger(proof.diagnosticCount) && proof.diagnosticCount>=0;
}

export async function nativeRustDiagnostics(cwd,file,signal,runtime,api) {
  const base={source:"omp:rust-analyzer-pull",file,server:"rust-analyzer",status:"INCONCLUSIVE"};
  let stage="runtime";
  try {
    if(!runtimeIdentity(runtime))throw new Error("Active OMP runtime identity unavailable");
    const workspace=await realpath(cwd), document=await realpath(resolve(cwd,file));
    if(!inside(workspace,document) || document!==resolve(cwd,file))
      throw new Error("Rust document is outside the canonical session workspace");
    const text=await readFile(document,"utf8");
    stage="native-client-import";
    const native=api??{
      client:await import("@oh-my-pi/pi-coding-agent/lsp/client"),
      config:await import("@oh-my-pi/pi-coding-agent/lsp/config")
    };
    stage="native-client-api";
    const missing=nativeRustCapabilities(native);
    if(missing.length)throw new Error("Missing native API: "+missing.join(", "));
    const {client:host,config}=native;
    stage="server-selection";
    const servers=config.getServersForFile(config.getConfig(workspace),document);
    if(servers.length!==1 || servers[0][0]!=="rust-analyzer" ||
        basename(servers[0][1].command)!=="rust-analyzer")
      throw new Error("Exactly one configured rust-analyzer server is required for this document");
    stage="client-workspace";
    const client=await host.getOrCreateClient(servers[0][1],workspace,undefined,signal);
    if(!host.isRustAnalyzerClient(client) || await realpath(client.cwd)!==workspace ||
        await host.foreignCheckout(client,document))
      throw new Error("Rust server workspace does not match the requested checkout");
    if(client.status!=="ready")throw new Error("Rust server is not ready");
    stage="native-client-state";
    if(typeof client.openFiles?.get!=="function" ||
        !Number.isSafeInteger(client.activeProgressTokens?.size) ||
        !Number.isSafeInteger(client.requestId) || client.requestId<0)
      throw new Error("Native document version, progress or request identity API unavailable");
    stage="document-sync";
    await host.reconcileOpenFilesFromDisk(client,signal);
    // Always send the current text and a new document version; do not reuse a
    // summary, global notification counter, or a cached unversioned publish.
    await host.syncContent(client,document,text,signal);
    const uri=pathToFileURL(document).href;
    const version=client.openFiles.get(uri)?.version;
    if(!Number.isSafeInteger(version)||version<=0)
      throw new Error("OMP did not expose a document version");
    stage="project-load";
    await host.waitForProjectLoaded(client,signal);
    signal?.throwIfAborted();
    if(!host.supportsDocumentDiagnostics(client))
      throw new Error("Rust server does not advertise document diagnostic pulls");
    const params={textDocument:{uri}};
    const request=(method,args=params)=>host.sendRequest(client,method,args,signal);
    const verifyDocument=async()=>{
      signal?.throwIfAborted();
      if(client.status!=="ready" || client.openFiles.get(uri)?.version!==version ||
          client.activeProgressTokens?.size!==0 ||
          await readFile(document,"utf8")!==text)
        throw new Error("Rust document or workspace is still changing");
      const status=await request("rust-analyzer/analyzerStatus");
      if(!rustWorkspaceLoaded(status,workspace)){
        const relevant=typeof status==="string"?status.split("\n").filter(line=>
          /^(Workspaces:|No workspaces|Loaded |Workspace root folders:|Crates for file |Crate: |Does not belong to any crate|Analysis retrieval was cancelled)/.test(line)).join("; ").slice(0,600):typeof status;
        throw new Error("Rust analyzer has not confirmed the requested document's crate and workspace ("+relevant+")");
      }
      if(await request("rust-analyzer/viewFileText",{uri})!==text)
        throw new Error("Rust analyzer document text differs from the checkout");
    };
    stage="workspace-and-document";
    await verifyDocument();
    stage="full-diagnostic-pull";
    // LSP full report with no previousResultId, from this native client.
    // Retry only explicit server cancellation/ContentModified, bounded by the
    // caller's deadline; neither cancellation nor a null response is clean.
    let response,requestId;
    for(let attempt=0;attempt<3;attempt++){
      signal?.throwIfAborted();
      requestId=client.requestId;
      try {response=await request("textDocument/diagnostic");break;}
      catch(error){
        if(![-32801,-32802].includes(error.code) ||
            error.data?.retriggerRequest===false || attempt===2)throw error;
        await host.waitForProjectLoaded(client,signal);
        await verifyDocument();
      }
    }
    if(!completeRustPull(response))throw new Error("Rust diagnostic request did not return a full report");
    if(!Number.isSafeInteger(requestId) || requestId<0 ||
        !Number.isSafeInteger(client.requestId) || client.requestId<=requestId)
      throw new Error("Native diagnostic request identity did not advance");
    await verifyDocument();
    signal?.throwIfAborted();
    if(client.openFiles.get(uri)?.version!==version || client.activeProgressTokens?.size!==0 ||
        client.status!=="ready" || await readFile(document,"utf8")!==text)
      throw new Error("Rust document changed while collecting diagnostics");
    const errors=response.items.filter(item=>item.severity===1);
    const output=response.items.map(item=>String(item.code??"")+" "+item.message).join("\n");
    return {...base,status:errors.length?"FAIL":response.items.length?"WARNING":"PASS",
      output:errors.length?errors.length+" errors\n"+output:output||"OK",
      freshness:{schema:2,adapter,runtime,workspace,uri,documentVersion:version,textHash:hash(text),
        reportKind:"full",crateLoaded:true,documentTextConfirmed:true,progressIdle:true,
        requestId,diagnosticCount:response.items.length}};
  } catch(error) {
    return {...base,apiUnavailable:["runtime","native-client-import","native-client-api","native-client-state"].includes(stage),
      reason:"Rust native diagnostic completion not verified ("+stage+"): "+error.message};
  }
}
