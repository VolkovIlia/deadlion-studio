import { constants } from 'node:fs';
import { lstat, mkdtemp, open, realpath, rm } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { pyrightCapsule } from './pyright-capsule.mjs';
import { withPyrightSession } from './pyright-stdio.mjs';

const MAX_SOURCE = 4 << 20, MAX_FILES = 128, MAX_MS = 60_000;

async function document(path, remaining) {
  if (await realpath(path) !== path) throw new Error('Expected canonical Pyright document');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > remaining) throw new Error('Invalid or oversized Pyright document');
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let count = 0;
    while (count < bytes.length) {
      const {bytesRead} = await file.read(bytes, count, bytes.length - count, count);
      if (bytesRead === 0) break;
      count += bytesRead;
    }
    if (count !== stat.size) throw new Error('Changing Pyright document');
    const data = bytes.subarray(0, count);
    return {path, uri: pathToFileURL(path).href, size: count,
      textHash: createHash('sha256').update(data).digest('hex'),
      text: new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(data)};
  } finally { await file.close(); }
}

async function documents(root, files, signal) {
  if (!Array.isArray(files) || !files.length || files.length > MAX_FILES || new Set(files).size !== files.length)
    throw new Error('Invalid Pyright document selection');
  const docs = [];
  let remaining = MAX_SOURCE;
  for (const file of files) {
    signal.throwIfAborted();
    const rel = relative(root, file);
    if (!isAbsolute(file) || !rel || /^\.\.(\/|$)/.test(rel) || !/\.pyi?$/.test(file))
      throw new Error('Expected Python document within project');
    const doc = await document(file, remaining);
    docs.push(doc);
    remaining -= doc.size;
  }
  return docs;
}

function settings(python, site, uri, root, analysis) {
  const analysisSettings={...analysis,logLevel:'Trace'};
  let configured = false, version, group;
  const registered = new Set();
  const groups = [];
  const missingEnvs = new Map();
  const configurationWarnings = new Set();
  function log({message, type}) {
    // Some projects name a local venv absent from this checkout. Pyright then
    // falls back to pythonPath. Verify the absence and the actual search paths.
    const missing = type <= 2 && /^venv ([\w.-]+) subdirectory not found in venv path (\/.+)\.$/.exec(message);
    if (missing && !['.','..'].includes(missing[1]) && resolve(missing[2]) === missing[2] &&
        (missing[2] === root || missing[2].startsWith(root+'/'))) {
      missingEnvs.set(resolve(missing[2],missing[1]),message);
      return;
    }
    // An unknown diagnostic rule is ignored by native Pyright in both
    // environments. Preserve that warning, not a fabricated source error.
    if (type <= 2 && /^Config contains unrecognized setting "report[A-Z][A-Za-z0-9]*"\.$/.test(message)) {
      configurationWarnings.add(message);
      return;
    }
    if (type === 1 || type === 2) throw new Error('Pyright environment or analysis issue: ' + message.slice(0, 500));
    version ??= /^Pyright language server (\d+\.\d+\.\d+) starting/.exec(message)?.[1];
    if (message === `Setting pythonPath for service "private": "${python}"`) configured = true;
    if (message.trim() === 'Search paths:') { group = []; groups.push(group); }
    else if (group && /^    \//.test(message)) group.push(message.trim());
    else group = undefined;
  }
  function handle({method, params, id}) {
    if (method === 'window/logMessage') log(params);
    if (method === 'workspace/configuration') return params.items.map(item => {
      if (item.scopeUri !== uri) throw new Error('Unexpected Pyright workspace configuration scope');
      if(item.section==='python.analysis')return analysisSettings;
      return item.section === 'python' ? {pythonPath:python,analysis:analysisSettings} : null;
    });
    if (method === 'client/registerCapability') {
      for (const r of params.registrations)
        if (r.method === 'textDocument/diagnostic') registered.add(r.id);
      return null;
    }
    if (method === 'client/unregisterCapability') {
      for (const r of params.unregisterations) registered.delete(r.id);
      return null;
    }
    if (id !== undefined && method !== 'workspace/diagnostic/refresh') throw new Error(`Unexpected Pyright request: ${method}`);
    return null;
  }
  async function confirmed() {
    const foreign = path => /\/(?:site|dist)-packages$/.test(path) && path !== site;
    if (!configured || !registered.size || !version || !groups.length ||
        groups.some(paths => !paths.includes(site) || paths.some(foreign)))
      throw new Error('Unconfirmed Pyright version, environment search paths or pull capability');
    for (const path of missingEnvs.keys()) {
      const exists=await lstat(path).catch(error=>{if(error.code!=='ENOENT')throw error;});
      if(exists)throw new Error('Configured Pyright venv exists outside the qualified search paths');
    }
    return {version,environmentNotices:[...missingEnvs.values()],configurationWarnings:[...configurationWarnings]};
  }
  return {handle, confirmed};
}

function diagnostic(item) {
  const {start, end} = item.range ?? {};
  if (item.source !== 'Pyright' || typeof item.message !== 'string' || !item.message ||
      ![1, 2, 3, 4].includes(item.severity) || (item.code !== undefined && typeof item.code !== 'string') ||
      ![start?.line, start?.character, end?.line, end?.character].every(n => Number.isSafeInteger(n) && n >= 0))
    throw new Error('Malformed Pyright document diagnostic');
  return {message: item.message, severity: item.severity, rule: item.code ?? null, line: start.line + 1, column: start.character + 1};
}

async function pull(channel, doc) {
  const params = {textDocument: {uri: doc.uri}};
  const report = await channel.request('textDocument/diagnostic', params);
  if (report?.kind !== 'full' || !Array.isArray(report.items) || !/^\d+$/.test(report.resultId ?? ''))
    throw new Error('Incomplete Pyright document pull');
  // A cold, unopened, or disabled document can return an empty full report.
  // Pyright only confirms "unchanged" for an open, checked, stable source file.
  const stable = await channel.request('textDocument/diagnostic', {...params, previousResultId: report.resultId});
  if (stable?.kind !== 'unchanged' || stable.resultId !== report.resultId)
    throw new Error('Unconfirmed Pyright document revision');
  const diagnostics = report.items.map(diagnostic);
  const status = diagnostics.some(d => d.severity === 1) ? 'FAIL' : diagnostics.length ? 'WARNING' : 'PASS';
  return {status, diagnostics, uri: doc.uri, documentVersion: 1, textHash: doc.textHash};
}

async function analyze(channel, uri, docs, config) {
  await channel.request('initialize', {processId: null, rootUri: uri, workspaceFolders: [{uri, name: 'private'}],
    capabilities: {workspace: {configuration: true}, textDocument: {diagnostic: {dynamicRegistration: true}}}});
  channel.notify('initialized', {});
  for (const doc of docs) channel.notify('textDocument/didOpen', {textDocument: {
    uri: doc.uri, languageId: 'python', version: 1, text: doc.text}});
  const files = {};
  for (const doc of docs) files[doc.path] = await pull(channel, doc);
  return {...await config.confirmed(), files};
}

export async function pinnedPyrightDiagnostics({root, files, python, server, analysis={autoSearchPaths:true}, signal, timeout = 15000}) {
  if (![root, python, server].every(p => typeof p === 'string' && isAbsolute(p) && p === resolve(p)) ||
      !Number.isFinite(timeout) || timeout < 1) throw new Error('Invalid pinned Pyright paths or budget');
  timeout = Math.min(Math.floor(timeout), MAX_MS);
  const deadline = AbortSignal.timeout(timeout);
  signal = signal ? AbortSignal.any([deadline, signal]) : deadline;
  signal.throwIfAborted();
  if (await realpath(root) !== root || root === '/') throw new Error('Expected canonical Pyright project root');
  const docs = await documents(root, files, signal);
  const scratch = await mkdtemp('/tmp/deadlion-pyright-');
  try {
    const {command, site} = await pyrightCapsule({root, python, server, timeout}, scratch);
    const uri = pathToFileURL(root).href, config = settings(python, site, uri, root, analysis);
    const result = await withPyrightSession(command, signal, config.handle, channel => analyze(channel, uri, docs, config));
    for (const doc of docs) {
      if ((await document(doc.path, doc.size)).textHash !== doc.textHash) throw new Error('Pyright document changed during pull');
    }
    signal.throwIfAborted();
    return result;
  } finally { await rm(scratch, {recursive: true, force: true}); }
}
