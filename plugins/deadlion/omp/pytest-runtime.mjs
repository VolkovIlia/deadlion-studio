import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { checkExecutable } from './contracts-command.mjs';
import { codegenMounts } from './pytest-codegen-tools.mjs';

const systemPaths = ['/usr/bin', '/usr/lib', '/usr/lib64', '/lib', '/lib64', '/bin', '/usr/share/zoneinfo'];
const ro = (src, dst) => ['--ro-bind', src, dst];

async function optional(operation) {
  try { return await operation; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function systemMounts(codegen, executable) {
  const mounts = [];
  if (codegen) {
    // No system-installed generator, formatter or ambient utility search for
    // this profile. The frozen shell script needs only these POSIX utilities.
    for (const name of ['bash','sh','mkdir','mktemp','rm','basename','find','sed','prlimit']) {
      const path = '/usr/bin/'+name;
      mounts.push(...ro(await realpath(path),path));
    }
    if (dirname(executable) === '/usr/bin') mounts.push(...ro(executable,executable));
    mounts.push('--symlink','/usr/bin','/bin');
  }
  for (const path of systemPaths) {
    if (codegen && (path === '/usr/bin' || path === '/bin')) continue;
    const target = await optional(realpath(path));
    if (!target) continue;
    if (path !== target && systemPaths.includes(target)) mounts.push('--symlink', target, path);
    else mounts.push(...ro(target, path));
  }
  return mounts;
}

// Prefixes may be under /tmp or HOME. Never bind the prefix, its bin/ directory,
// or an arbitrary symlink target as a directory. Only mount Python runtime data.
async function runtimeDirectory(path, destination) {
  if (await realpath(path) !== path || !(await lstat(path)).isDirectory())
    throw new Error(`Expected a real Python runtime directory: ${path}`);
  return ro(path, destination);
}

async function baseRuntime(executable) {
  const name = basename(executable);
  if (!/^python3\.\d+t?$/.test(name) || basename(dirname(executable)) !== 'bin')
    throw new Error('Expected a pinned versioned CPython executable');
  if (dirname(executable) === '/usr/bin') return { executable, name, mounts: [] };
  const lib = join(dirname(dirname(executable)), 'lib');
  const target = '/runtime/bin/' + name;
  const mounts = [...ro(executable, target), ...await runtimeDirectory(join(lib, name), '/runtime/lib/' + name)];
  for (const soname of [`lib${name}.so.1.0`, `lib${name}.so`, 'libpython3.so']) {
    const path = await optional(realpath(join(lib, soname)));
    if (path && dirname(path) === lib && (await lstat(path)).isFile())
      mounts.push(...ro(path, '/runtime/lib/' + soname));
  }
  return { executable: target, name, mounts };
}

async function checkCodegenVenv(pin,python,prefix,config) {
  const cfg = join(prefix,'pyvenv.cfg');
  if (pin.path !== python || prefix !== dirname(dirname(python)) || dirname(pin.real) === join(prefix,'bin') ||
      await realpath(cfg) !== cfg || !/^include-system-site-packages\s*=\s*false\s*$/im.test(config ?? '') ||
      /^include-system-site-packages\s*=\s*true\s*$/im.test(config))
    throw new Error('Codegen needs the original pinned, isolated Python venv');
  await checkExecutable(pin);
}

export async function pythonRuntime(python, scratch, codegenPython) {
  if (!isAbsolute(python)) throw new Error('Expected an absolute pinned Python executable');
  const prefix = await realpath(dirname(dirname(python)));
  const cfg = join(prefix, 'pyvenv.cfg');
  const config = await optional(readFile(cfg, 'utf8'));
  if (codegenPython) await checkCodegenVenv(codegenPython,python,prefix,config);
  const pinned = codegenPython?.real ?? await realpath(python);
  const venvPrefix = Boolean(config) && (Boolean(codegenPython) || dirname(pinned) === join(prefix, 'bin'));
  let base = pinned;
  // A venv created with --copies contains a real binary; its stdlib still
  // belongs to the installation named in pyvenv.cfg, not the venv itself.
  if (config && dirname(base) === join(prefix, 'bin')) {
    const home = config.match(/^home\s*=\s*(.+)$/m)?.[1].trim();
    if (!home || !isAbsolute(home)) throw new Error('Missing absolute venv base home');
    const version = config.match(/^version(?:_info)?\s*=\s*(3\.\d+)/m)?.[1];
    if (!version) throw new Error('Missing venv base Python version');
    base = await realpath(join(home, 'python' + version));
  }
  const runtime = await baseRuntime(base);
  const mounts = [...await systemMounts(codegenPython, runtime.executable), ...runtime.mounts];
  if (config === undefined) return { executable: runtime.executable, mounts };
  const prefixMounts = [], env = {};
  if (venvPrefix) {
    // A codegen venv launches its own bin/* scripts (including shebangs that
    // name the original prefix) and the generator/interpreter. Mount the whole
    // approved prefix read-only and put its bin first for subprocesses.
    if (prefix.startsWith('/tmp/')) {
      let current = '/tmp';
      for (const part of relative('/tmp', dirname(prefix)).split('/').filter(Boolean)) {
        current = join(current, part);
        prefixMounts.push('--dir', current);
      }
    }
    prefixMounts.push(...ro(prefix, prefix));
    env.PATH = (codegenPython ? '/venv/bin:' : '') + join(prefix, 'bin') + ':/runtime/bin:/usr/bin:/bin';
  }
  const stdlib = join(prefix, 'lib', runtime.name, 'site-packages');
  mounts.push(...await runtimeDirectory(stdlib, `/venv/lib/${runtime.name}/site-packages`));
  const cfgPath = join(scratch, 'pyvenv.cfg');
  const includeSystem = /^include-system-site-packages\s*=\s*true\s*$/im.test(config);
  await writeFile(cfgPath, `home = ${dirname(runtime.executable)}\ninclude-system-site-packages = ${includeSystem}\n`);
  mounts.push(...ro(cfgPath, '/venv/pyvenv.cfg'), '--symlink', 'lib', '/venv/lib64');
  if (pinned === base) mounts.push('--symlink', runtime.executable, '/venv/bin/python');
  else mounts.push(...ro(pinned, '/venv/bin/python'));
  for (const name of ['python3', runtime.name]) mounts.push('--symlink', 'python', '/venv/bin/' + name);
  if (codegenPython) mounts.push(...await codegenMounts(python,stdlib,`/venv/lib/${runtime.name}/site-packages`,scratch));
  return { executable: '/venv/bin/python', mounts, prefixMounts, env };
}
