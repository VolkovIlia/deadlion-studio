import cp from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';

// Supply the CI installation to the supervised OS interpreter only. Run the
// actual isolated startup, bundled loader, Lizard parser and result checks.
export function packageInstallation(t, dirs) {
  const spawn = cp.spawn;
  const patch = t.mock.method(cp, 'spawn', (file, argv, options) => {
    const pos = argv.indexOf('-c');
    if (file !== '/usr/bin/python3' || pos < 0) return spawn(file, argv, options);
    const args = [...argv];
    args[pos + 1] = `import site\nsite.getsitepackages=lambda *a: ${JSON.stringify(dirs)}\nsite._get_path=lambda *a: '/nonexistent'\n` + args[pos + 1];
    return spawn(file, args, options);
  });
  syncBuiltinESMExports();
  t.after(() => { patch.mock.restore(); syncBuiltinESMExports(); });
}

export function testPackages() {
  const code = 'import json,lizard,pathlib,sys; print(json.dumps([lizard.version,[p for p in sys.path if pathlib.Path(p).name in ("site-packages","dist-packages")]]))';
  return JSON.parse(cp.execFileSync('python3', ['-c', code], {cwd:'/', encoding:'utf8'}));
}
