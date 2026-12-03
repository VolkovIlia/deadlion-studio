import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pinnedPyrightDiagnostics } from '../plugins/deadlion/omp/pyright-worker.mjs';

const server = process.env.DL_TEST_PYRIGHT_SERVER || execFileSync('/bin/sh',
  ['-c', 'command -v pyright-langserver'], { encoding: 'utf8' }).trim();

async function fixture(t) {
  const dir = await mkdtemp('/tmp/deadlion-pyright-test-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'project'), venv = join(dir, 'selected');
  await mkdir(root);
  execFileSync('/usr/bin/python3', ['-I', '-m', 'venv', '--without-pip', venv]);
  const python = join(venv, 'bin/python');
  const site = execFileSync(python, ['-I', '-c', 'import sysconfig; print(sysconfig.get_path("purelib"))'],
    { encoding: 'utf8' }).trim();
  return { root, python, server, site, timeout: 20000 };
}

test('pinned native server resolves venv and project imports, preserving genuine diagnostics', async t => {
  const f = await fixture(t);
  const { root, site } = f;
  const extra = join(root, 'other source');
  await mkdir(extra);
  await writeFile(join(extra, 'configured.py'), 'flag: bool = True\n');
  await writeFile(join(root, 'pyrightconfig.json'), JSON.stringify({
    extraPaths: ['other source'], reportUnusedVariable: 'warning',
  }));
  await writeFile(join(site, 'pinned_only.py'), 'count: int = 42\n');
  // Executing venv .pth code or loading a project sitecustomize would make this import pass.
  await mkdir(join(site, 'hidden'));
  await writeFile(join(site, 'hidden', 'not_on_search_path.py'), 'x = 1\n');
  const startup = `import sys; sys.path.insert(0, ${JSON.stringify(join(site, 'hidden'))})\n`;
  await writeFile(join(site, 'bad.pth'), startup);
  await writeFile(join(root, 'sitecustomize.py'), startup);
  const sources = {
    'clean file.py': 'from pinned_only import count\nfrom configured import flag\nvalue: int = count if flag else 0\n',
    'bad.py': 'from pinned_only import count\nwrong: str = count\n',
    'missing.py': 'import not_on_search_path\n',
    'warning.py': 'def read() -> int:\n    forgotten = 42\n    return 1\n',
  };
  const files = Object.keys(sources).map(name => join(root, name));
  await Promise.all(Object.values(sources).map((text, i) => writeFile(files[i], text)));
  const result = await pinnedPyrightDiagnostics({ ...f, files });
  assert.match(result.version, /^\d+\.\d+\.\d+$/);
  const [clean, bad, missing, warning] = files.map(file => result.files[file]);
  assert.deepEqual(clean, {status: 'PASS', uri: pathToFileURL(files[0]).href, documentVersion: 1,
    textHash: createHash('sha256').update(sources['clean file.py']).digest('hex'), diagnostics: []});
  assert.equal(bad.status, 'FAIL');
  assert.ok(bad.diagnostics.some(d => d.severity === 1 && d.rule === 'reportAssignmentType' && d.line === 2));
  assert.equal(missing.status, 'FAIL');
  assert.ok(missing.diagnostics.some(d => d.rule === 'reportMissingImports' && d.column === 8));
  assert.equal(warning.status, 'WARNING');
  assert.ok(warning.diagnostics.some(d => d.severity === 2 && d.rule === 'reportUnusedVariable' && d.line === 2));
});

test('a conflicting project venv cannot certify an import from the wrong installation', async t => {
  const f = await fixture(t), file = join(f.root, 'example.py');
  execFileSync('/usr/bin/python3', ['-I', '-m', 'venv', '--without-pip', join(f.root, 'other')]);
  await writeFile(join(f.root, 'pyrightconfig.json'), JSON.stringify({venvPath: '.', venv: 'other'}));
  await writeFile(file, 'x = 1\n');
  await assert.rejects(pinnedPyrightDiagnostics({ ...f, files: [file] }), /environment|venv|search path/i);
});

test('already cancelled diagnostics cannot return a current report', async t => {
  const f = await fixture(t), file = join(f.root, 'entry.py');
  await writeFile(file, 'pass\n');
  await assert.rejects(pinnedPyrightDiagnostics({ ...f, files: [file], signal: AbortSignal.abort() }), /abort|cancel/i);
});

test('nonregular environment files and expired deadlines cannot produce a clean pull', async t => {
  const f = await fixture(t), file = join(f.root, 'entry.py');
  await writeFile(file, 'x = 1\n');
  execFileSync('/usr/bin/mkfifo', [join(f.site, 'blocked.pth')]);
  await assert.rejects(pinnedPyrightDiagnostics({ ...f, files: [file], timeout:10000 }));
  await rm(join(f.site, 'blocked.pth'));
  await assert.rejects(pinnedPyrightDiagnostics({ ...f, files: [file], timeout:1 }), /timeout|timed out/i);
});

test('a checkout PATH entry cannot supply the private server runtime',async t=>{
  const f=await fixture(t), file=join(f.root,'example.py'),bin=join(f.root,'bin');
  await writeFile(file,'x = 1\n');await mkdir(bin);await symlink(process.execPath,join(bin,'node'));
  const path=process.env.PATH;
  try {
    process.env.PATH=bin+':'+path;
    await assert.rejects(pinnedPyrightDiagnostics({...f,files:[file]}),/outside the checkout/);
  } finally {process.env.PATH=path;}
});
