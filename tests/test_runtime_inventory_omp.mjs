import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp, readFile, rename, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {inventory} from '../plugins/deadlion/omp/evidence.mjs';

async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'dl-runtime-inventory-'));
  t.after(() => rm(cwd, {recursive:true, force:true}));
  const python = execFileSync('python3', ['-I', '-c', 'import sys; print(sys.executable)'], {encoding:'utf8'}).trim();
  await symlink(python, join(cwd, 'python3'));
  const env = {...process.env, PATH:cwd, HOME:cwd};
  const install = async body => {
    await writeFile(join(cwd, 'next'), '#!/bin/sh\necho probe >> calls\n' + body, {mode:0o755});
    await rename(join(cwd, 'next'), join(cwd, 'omp'));
  };
  return {cwd, install, probe:options => inventory(cwd, {}, {env, ...options})};
}

test('inventory reuses only the stable executable version', async t => {
  const {cwd, install, probe} = await fixture(t);
  await install('echo 1.0');
  assert.equal((await probe()).omp, '1.0');
  const config = join(cwd, 'lsp.json');
  await writeFile(config, '{}');
  const next = await probe();
  assert.ok(next.configs.includes(config));
  assert.equal(next.omp, '1.0');
  assert.equal(await readFile(join(cwd, 'calls'), 'utf8'), 'probe\n');
  await install('echo 2.0');
  assert.equal((await probe()).omp, '2.0');
  assert.equal(await readFile(join(cwd, 'calls'), 'utf8'), 'probe\nprobe\n');
});

test('a missing or failing executable cannot reuse a previous version', async t => {
  const {cwd, install, probe} = await fixture(t);
  await install('echo ok');
  assert.equal((await probe()).omp, 'ok');
  await install('echo incorrect; exit 1');
  await assert.rejects(probe(), /omp.*--version/);
  await rm(join(cwd, 'omp'));
  assert.equal((await probe()).omp, null);
});

test('a cold probe uses the caller budget rather than a nested timer', async t => {
  const {install, probe} = await fixture(t);
  await install('/bin/sleep 3.1; echo slow');
  await assert.rejects(probe({timeout:200}), /analysis timeout/);
  assert.equal((await probe({timeout:10000})).omp, 'slow');
});

test('aborting inventory terminates the running version process group', async t => {
  const {cwd, install, probe} = await fixture(t);
  await install("trap 'echo stopped > stopped; exit 1' TERM\necho ready > ready\n/bin/sleep 20");
  const controller = new AbortController();
  const stopped = assert.rejects(probe({signal:controller.signal, timeout:10000}), /CANCELLED/);
  try {
    const timeout = AbortSignal.timeout(5000);
    while (!await readFile(join(cwd, 'ready'), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
    })) await delay(10, undefined, {signal:timeout});
  } finally {
    controller.abort();
    await stopped;
  }
  assert.equal(await readFile(join(cwd, 'stopped'), 'utf8'), 'stopped\n');
});
