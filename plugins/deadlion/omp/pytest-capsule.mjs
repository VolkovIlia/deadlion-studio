import { lstat, mkdtemp, open, readdir, realpath, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execute } from './process.mjs';
import { scopedPytestArgs } from './plan-check-proposal.mjs';
import { pythonRuntime } from './pytest-runtime.mjs';

const MAX_MS = 120_000;
const MAX_REPORT = 1 << 20;
const reportPlugin = fileURLToPath(new URL('./pytest_revision_report.py', import.meta.url));
const reportPath = '/evidence/report.json';
const offline = {
  HOME: '/tmp/home', TMPDIR: '/tmp', PATH: '/venv/bin:/runtime/bin:/usr/bin:/bin',
  LC_ALL: 'C.UTF-8', LD_LIBRARY_PATH: '/runtime/lib', OPENBLAS_NUM_THREADS: '1',
  TEST: '1', TELEGRAM_BOT_TOKEN: '123456789:' + 'OFFLINE'.repeat(5),
  JWT_SECRET: 'offline-test-only-not-a-signing-key', TELEGRAM_WEBHOOK_SECRET: 'offline-test-only',
  DL_PYTEST_REVISION_REPORT: reportPath,
};

// Import pytest and the verifier before enabling normal project imports. In
// particular a project-local pytest.py or pytest_revision_report.py isn't the runner.
const bootstrap = `import sys, pytest
sys.path.insert(0, '/verifier')
import pytest_revision_report
sys.path.insert(1, '/work')
sys.exit(pytest.main(['-p', 'pytest_revision_report', *sys.argv[1:]]))`;

async function privateDirectory(path) {
  const st = await lstat(path);
  return st.isDirectory() && st.uid === process.getuid() && !(st.mode & 0o077);
}

// Only the controller's disposable-service helper can supply these sockets.
// Reject unexpected files instead of exposing the contents of a mistaken path.
async function disposableSockets(sockets) {
  if (!isAbsolute(sockets) || await realpath(sockets) !== sockets)
    throw new Error('Expected a private, real disposable socket directory');
  if (!(await privateDirectory(sockets)) && !(await privateDirectory(dirname(sockets))))
    throw new Error('Disposable sockets must be in a controller-private directory');
  const entries = await readdir(sockets, { withFileTypes: true });
  const names = new Set();
  for (const entry of entries) {
    if (entry.isFile() && entry.name === '.s.PGSQL.5432.lock') continue;
    if (!entry.isSocket() || !['.s.PGSQL.5432', 'redis.sock'].includes(entry.name))
      throw new Error('Unexpected entry in disposable socket directory');
    names.add(entry.name);
  }
  return names;
}

async function serviceMount(services) {
  if (!services) return [];
  const { sockets, databaseUrl, redisUrl } = services;
  const names = await disposableSockets(sockets);
  const dest = '/run/deadlion-services';
  const mounts = ['--ro-bind', sockets, dest];
  for (const [url, variable, expected, socket] of [
    [databaseUrl, 'DATABASE_URL', 'postgresql://deadlion@/deadlion?host=' + dest, '.s.PGSQL.5432'],
    [redisUrl, 'REDIS_URL', 'unix://' + dest + '/redis.sock?db=0', 'redis.sock'],
  ]) {
    if (url == null && !names.has(socket)) continue;
    if (url !== expected || !names.has(socket)) throw new Error(`Invalid disposable ${variable}`);
    mounts.push('--setenv', variable, url);
  }
  return mounts;
}

function command(root, runtime, args, report, timeout, sockets, serialNode) {
  const environment = Object.entries(offline).flatMap(([k, v]) => ['--setenv', k, v]);
  if (serialNode) environment.push('--setenv', 'DL_PYTEST_SERIAL_NODE', serialNode);
  return ['/usr/bin/bwrap', '--unshare-all', '--unshare-user', '--disable-userns',
    '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--clearenv', ...environment, ...sockets,
    ...runtime.mounts, '--proc', '/proc', '--dev', '/dev', '--size', '16777216', '--tmpfs', '/dev/shm',
    '--remount-ro', '/dev', '--size', '134217728', '--tmpfs', '/tmp', '--dir', '/tmp/home',
    '--ro-bind', root, '/work', '--ro-bind', reportPlugin, '/verifier/pytest_revision_report.py',
    '--bind', report, reportPath, '--remount-ro', '/', '--chdir', '/work', '--',
    '/usr/bin/prlimit', `--cpu=${Math.ceil(timeout / 1000)}`, '--as=2147483648', '--nofile=256',
    '--nproc=64', '--fsize=16777216', '--core=0', '--', runtime.executable, '-I', '-B', '-c', bootstrap, ...args];
}

async function readReport(handle) {
  const { size } = await handle.stat();
  if (!size || size > MAX_REPORT) return null;
  const bytes = await handle.readFile();
  try { return JSON.parse(bytes); }
  catch (error) { if (error instanceof SyntaxError) return null; throw error; }
}

// The caller owns materialization: root must contain only approved frozen files,
// never a live checkout. The optional socket capability comes only from the controller.
export async function runPytestCapsule({ root, python, args, options = {}, services, codegenPython, serialNode }) {
  if (!isAbsolute(root)) throw new Error('Expected an absolute frozen root');
  args = scopedPytestArgs(args);
  const timeout = Math.min(options.timeout ?? MAX_MS, MAX_MS);
  if (!Number.isFinite(timeout) || timeout <= 0) throw new Error('analysis budget exhausted');
  const scratch = await mkdtemp(join(options.scratch?.directory ?? tmpdir(), 'deadlion-pytest-'));
  try {
    const runtime = await pythonRuntime(python, scratch, codegenPython);
    const report = join(scratch, 'report.json');
    const handle = await open(report, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    try {
      const argv = command(root, runtime, args, report, timeout, await serviceMount(services), serialNode);
      const result = await execute(argv, { cwd: '/', env: {}, signal: options.signal, timeout });
      return { ...result, pytestReport: await readReport(handle) };
    } finally { await handle.close(); }
  } finally { await rm(scratch, { recursive: true, force: true }); }
}
