import {isAbsolute} from 'node:path';

// Recheck only the same native server and analysis policy. Unsupported custom
// launchers/settings stay with the existing OMP diagnostic; no quiet fallback.
export function launchPolicy(config) {
  if(!config || !isAbsolute(config.resolvedCommand??'') || JSON.stringify(config.args)!=='["--stdio"]' ||
     Object.keys(config.initializationOptions??{}).length || Object.keys(config.env??{}).length)return;
  const settings=config.settings??{};
  if(Object.keys(settings).some(k=>k!=='python'))return;
  const py=settings.python??{};
  if(Object.keys(py).some(k=>k!=='analysis' && k!=='pythonPath'))return;
  const analysis=py.analysis??{};
  const allowed=new Set(['autoSearchPaths','diagnosticMode','useLibraryCodeForTypes','typeCheckingMode','diagnosticSeverityOverrides']);
  if(Object.keys(analysis).some(k=>!allowed.has(k)) || (analysis.diagnosticMode && analysis.diagnosticMode!=='openFilesOnly'))return;
  return {server:config.resolvedCommand,python:py.pythonPath,analysis};
}

export async function nativePyrightLaunch(cwd,file,signal) {
  const {getConfig,getServersForFile}=await import('@oh-my-pi/pi-coding-agent/lsp/config');
  const rows=getServersForFile(getConfig(cwd),file).filter(([name])=>name==='pyright');
  if(rows.length!==1)return;
  const config=rows[0][1],launch=launchPolicy(config);
  if(!launch)return;
  const {getOrCreateClient}=await import('@oh-my-pi/pi-coding-agent/lsp/client');
  const client=await getOrCreateClient(config,cwd,undefined,signal);
  if(client.status==='ready' && client.cwd===cwd)return {...launch,root:cwd};
}
