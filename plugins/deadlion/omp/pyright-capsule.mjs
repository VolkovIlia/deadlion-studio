import { constants } from 'node:fs';
import { open, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';
import { pythonRuntime } from './pytest-runtime.mjs';

const probe = fileURLToPath(new URL('./pyright_probe.py', import.meta.url));
const ro = (src, dest = src) => ['--ro-bind', src, dest];
const within = (root, path) => path === root || !relative(root, path).match(/^\.\.(\/|$)/);
const exists = path => stat(path).then(() => true, error => {
  if (error.code !== 'ENOENT') throw error;
  return false;
});

// npm resolves its node from PATH (e.g. setup-node in a hosted tool cache).
// Expose only the external executable, never its prefix or a checkout shim.
async function nodeRuntime(root) {
  const home=userInfo().homedir;
  const prefixes=['/usr','/opt',join(home,'.local'),join(home,'.nvm','versions','node')];
  for(const dir of (process.env.PATH??'').split(':')){
    if(!isAbsolute(dir))continue;
    const candidate=join(dir,'node');
    const actual=await realpath(candidate).catch(error=>{
      if(error.code!=='ENOENT' && error.code!=='ENOTDIR')throw error;
    });
    if(!actual)continue;
    if(within(root,candidate) || within(root,actual) || !prefixes.some(prefix=>within(prefix,actual)))
      throw new Error('Expected an operator-installed Node runtime outside the checkout');
    const handle=await open(actual,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try {
      const info=await handle.stat(),magic=Buffer.alloc(4);
      if(!info.isFile() || !(info.mode&0o111) || (info.mode&0o002) || (info.uid!==0 && info.uid!==process.getuid()) ||
         (await handle.read(magic,0,4,0)).bytesRead!==4 || magic.readUInt32BE()!==0x7f454c46)
        throw new Error('Expected a trusted native Node executable');
    } finally {await handle.close();}
    return actual;
  }
  throw new Error('Node runtime unavailable for pinned Pyright');
}

// pip's console script normally enables host site initialization before importing
// pyright. Run that exact script, but expose only its installed distribution and
// dependencies. -I -S excludes .pth files, cwd, PYTHONPATH and user customizers.
async function pythonLauncher(entry) {
  const lib = join(dirname(dirname(entry)), 'lib');
  const sites = [];
  for (const name of await readdir(lib)) {
    if (!/^python3\.\d+$/.test(name)) continue;
    const site = join(lib, name, 'site-packages');
    if (await exists(join(site, 'pyright/dist/langserver.index.js'))) sites.push(site);
  }
  if (sites.length !== 1) throw new Error('Pinned Pyright wrapper has no unique bundled server');
  const pkg = join(sites[0], 'pyright');
  if (await realpath(pkg) !== pkg) throw new Error('Indirect Pyright package root');
  const mounts = [...ro(entry, '/driver/pyright-langserver'), ...ro(pkg, '/driver/modules/pyright')];
  const typing = join(sites[0], 'typing_extensions.py');
  if (await exists(typing)) mounts.push(...ro(typing, '/driver/modules/typing_extensions.py'));
  const bootstrap = `import runpy,site,sys
sys.path.extend(['/driver/modules',*site.getsitepackages(['/usr'])])
sys.argv=sys.argv[1:]
runpy.run_path(sys.argv[0],run_name='__main__')`;
  return { mounts, command: ['/usr/bin/python3', '-I', '-S', '-B', '-c', bootstrap, '/driver/pyright-langserver'] };
}

async function launcher(server, root) {
  const entry = await realpath(server);
  if (within(root, entry)) throw new Error('Project-owned Pyright server is not trusted');
  if (basename(entry) === 'langserver.index.js') {
    const pkg = JSON.parse(await readFile(join(dirname(entry), 'package.json'), 'utf8'));
    if (pkg.name !== 'pyright' || resolve(dirname(entry), pkg.bin['pyright-langserver']) !== entry)
      throw new Error('Expected pinned Pyright language server package entry');
    return { mounts: ro(dirname(entry), '/driver/npm'), command: ['/control/bin/node', '/driver/npm/langserver.index.js'] };
  }
  if (basename(entry) !== 'pyright-langserver' || !/^#![^\n]*python[\d.]*\r?\n/.test(await readFile(entry, 'utf8')))
    throw new Error('Unsupported pinned Pyright language server entry');
  return pythonLauncher(entry);
}

async function interpreter(root, python, scratch) {
  const prefix = dirname(dirname(python));
  if (within(root, prefix) || within(prefix, root) || await realpath(prefix) !== prefix)
    throw new Error('Expected a separately pinned Python environment');
  const config = await readFile(join(prefix, 'pyvenv.cfg'), 'utf8');
  if (!/^include-system-site-packages\s*=\s*false\s*$/im.test(config))
    throw new Error('Expected isolated venv site packages');
  const runtime = await pythonRuntime(python, scratch);
  if (runtime.mounts.some((value, i, all) => all[i - 1] === '--ro-bind' && within(root, value)))
    throw new Error('Project-owned Python runtime is not trusted');
  const dest = runtime.mounts.find(p => /^\/venv\/lib\/python3\.\d+t?\/site-packages$/.test(p));
  if (!dest) throw new Error('Pinned venv site packages unavailable');
  const site = join(prefix, relative('/venv', dest));
  const wrapper = join(scratch, 'probe');
  await writeFile(wrapper, `#!/bin/sh\nexec ${runtime.executable} -I -S -B /control/probe.py "$@"\n`, {mode: 0o700});
  return {site, mounts: [...runtime.mounts, ...ro(site), ...ro(wrapper, python), ...ro(probe, '/control/probe.py')]};
}

export async function pyrightCapsule({ root, python, server, timeout }, scratch) {
  const runtime = await interpreter(root, python, scratch);
  const driver = await launcher(server, root);
  const env = {HOME: '/tmp/home', TMPDIR: '/tmp', PATH: '/control/bin', LC_ALL: 'C.UTF-8',
    DL_PYRIGHT_SITE: runtime.site, PYRIGHT_PYTHON_NODEJS_WHEEL: '0', LD_LIBRARY_PATH: '/runtime/lib',
    NODE_OPTIONS: '--max-old-space-size=512'};
  const args = ['--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session',
    '--cap-drop', 'ALL', '--clearenv', ...Object.entries(env).flatMap(([k, v]) => ['--setenv', k, v]),
    '--size', '67108864', '--tmpfs', '/tmp', '--dir', '/tmp/home', ...runtime.mounts, ...driver.mounts,
    '--ro-bind-try', '/usr/share/nodejs', '/usr/share/nodejs', ...ro(await nodeRuntime(root), '/control/bin/node'),
    '--proc', '/proc', '--dev', '/dev', '--remount-ro', '/dev', ...ro(root), '--remount-ro', '/', '--chdir', '/', '--',
    '/usr/bin/prlimit', `--cpu=${Math.ceil(timeout / 1000)}`, '--nproc=64', '--nofile=256', '--core=0',
    '--as=3221225472', '--fsize=16777216', '--', ...driver.command, '--stdio'];
  return { command: ['/usr/bin/bwrap', ...args], site: runtime.site };
}
