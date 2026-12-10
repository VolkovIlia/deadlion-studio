"""Exercise live and frozen structural analysis with the actual installed Lizard."""
import hashlib
import json
import os
import shutil
from pathlib import Path
import subprocess
import sys
import venv

import pytest


SCRIPT = Path(__file__).resolve().parents[1] / 'plugins/deadlion/omp/structural.py'


def run(root, *args, env=None, python=sys.executable, discover=True):
    flags = ['--discover-lizard'] if discover else []
    return subprocess.run([python, '-I', '-S', SCRIPT, *flags, *args], cwd=root,
                          env=env, text=True, capture_output=True, timeout=8)


def metrics(*args, **kwargs):
    result = run(*args, **kwargs)
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout)


@pytest.fixture
def checkout(tmp_path):
    root = tmp_path / 'checkout'
    root.mkdir()
    subprocess.run(['git', 'init', '-q', root], check=True)
    return root


def manifest(scratch, files):
    rows = []
    for name, data in files.items():
        digest = hashlib.sha256(data).hexdigest()
        blob = scratch / digest
        blob.write_bytes(data)
        rows.append(dict(path=name, blob=str(blob), sha256=digest))
    path = scratch / 'manifest.json'
    path.write_text(json.dumps(rows))
    return path


def test_frozen_matches_live_without_opening_logical_names(tmp_path, checkout):
    files = {'view.vue': b'<script>\nfunction view(x) { return x + 1; }\n</script>\n',
             'tool.js': b'// \xff\r\nfunction answer() { return 42; }\r\n',
             'command': b'#!/usr/bin/python3\nraise RuntimeError()\ndef main():\n    pass\n'}
    for name, data in files.items():
        (checkout / name).write_bytes(data)
    hostile_env = dict(os.environ, PYTHONUSERBASE=str(checkout), HOME=str(checkout), PYTHONPATH=str(checkout))
    live = metrics(checkout, env=hostile_env)
    assert live['lizard'] is True and live['lizardVersion']
    frozen = manifest(tmp_path, files)
    for name in files:
        (checkout / name).unlink()
    records = metrics(checkout, '--frozen', frozen, live['lizardVersion'])
    assert records == live['files']
    for name, data in files.items():
        record = records[name]
        text = data.decode('utf-8', errors='replace')
        assert record['fingerprint'] == hashlib.sha256(text.encode()).hexdigest()
        assert record['lines'] == len(text.splitlines())
        assert record['issue'] is None and record['functions']
    assert records['command']['functions'][0]['name'] == 'main'


def test_dependency_discovery_ignores_project_and_startup_hooks(tmp_path, checkout):
    import lizard
    import pathspec
    import pygments

    prefix = tmp_path / 'venv'
    venv.EnvBuilder(with_pip=False).create(prefix)
    packages = next(prefix.glob('lib/python*/site-packages'))
    installed = Path(lizard.__file__).parent
    for entry in installed.glob('lizard*'):
        (packages / entry.name).symlink_to(entry)
    for dependency in (pathspec, pygments):
        (packages / dependency.__name__).symlink_to(Path(dependency.__file__).parent)
    marker = tmp_path / 'hook-ran'
    hook = f'import pathlib; pathlib.Path({str(marker)!r}).touch()\n'
    (packages / 'startup.pth').write_text(hook)
    (packages / 'sitecustomize.py').write_text(hook)
    (checkout / 'lizard.py').write_text(hook + 'raise AssertionError()\n')
    (checkout / 'sitecustomize.py').write_text(hook)
    (checkout / 'script.js').write_text('function foo() { return 1; }\n')
    env = dict(os.environ, PYTHONUSERBASE=str(checkout), HOME=str(checkout), PYTHONPATH=str(checkout))
    data = metrics(checkout, env=env, python=prefix / 'bin/python')
    assert not marker.exists()
    assert data['files']['script.js']['functions'][0]['name'].split('(')[0].strip() == 'foo'


def test_discovery_rejects_dependency_linked_back_to_checkout(tmp_path, checkout):
    prefix = tmp_path / 'venv'
    venv.EnvBuilder(with_pip=False).create(prefix)
    packages = next(prefix.glob('lib/python*/site-packages'))
    marker = tmp_path / 'imported'
    hostile = checkout / 'lizard.py'
    hostile.write_text(f'from pathlib import Path\nPath({str(marker)!r}).touch()\n')
    (packages / 'lizard.py').symlink_to(hostile)
    (checkout / 'tool.js').write_text('function secret() { return 1; }')
    data = metrics(checkout, python=prefix / 'bin/python')
    assert not marker.exists()
    assert data['lizard'] is False
    assert data['files']['tool.js']['issue'] == 'Lizard unavailable'


def test_changed_rows_preserve_project_metrics(checkout):
    app = checkout / 'app'
    app.mkdir()
    (app / 'package.json').write_text('{"dependencies":{"sample":"1"}}')
    (app / '.budget').write_text('sloc 8\ndeps 1\n')
    (app / 'main.js').write_text('function f() {\n  return 1;\n}\n')
    (checkout / 'other.py').write_text('x = 1\n# comment\n')
    (checkout / 'test_helper.py').write_text('assert True\n')
    live = metrics(checkout)
    changed = metrics(checkout, '--changed', json.dumps(['app/main.js', 'deleted.js']))
    assert changed == {**live, 'files': {'app/main.js': live['files']['app/main.js']}}
    assert changed['sloc'] == 4
    assert changed['projects']['app']['deps'] == ['sample']


def test_explicit_no_site_reports_absence(checkout):
    (checkout / 'tool.js').write_text('function answer() { return 42; }')
    data = metrics(checkout, discover=False)
    assert data['lizard'] is False
    assert data['files']['tool.js']['issue'] == 'Lizard unavailable'


@pytest.mark.parametrize('defect', ['modified', 'symlink', 'linked-directory', 'fifo', 'relative', 'version', 'oversized'])
def test_invalid_frozen_inputs_fail_closed(tmp_path, checkout, defect):
    frozen = manifest(tmp_path, {'app.js': b'function answer() { return 1; }\n'})
    rows = json.loads(frozen.read_text())
    blob = Path(rows[0]['blob'])
    version = []
    if defect == 'modified':
        blob.write_text('changed')
    elif defect == 'symlink':
        blob.symlink_to(blob.rename(tmp_path / 'original'))
    elif defect == 'linked-directory':
        link = checkout / 'scratch'
        link.symlink_to(tmp_path, target_is_directory=True)
        rows[0]['blob'] = str(link / blob.name)
    elif defect == 'fifo':
        blob.unlink()
        os.mkfifo(blob)
    elif defect == 'relative':
        rows[0]['blob'] = os.path.relpath(blob, checkout)
    elif defect == 'version':
        version = ['not-the-installed-version']
    elif defect == 'oversized':
        with blob.open('wb') as handle:
            handle.truncate((64 << 20) + 1)
    frozen.write_text(json.dumps(rows))
    result = run(checkout, '--frozen', frozen, *version)
    assert result.returncode != 0 and not result.stdout
    assert ('version' if version else 'blob') in result.stderr.lower()


def test_shell_function_free_proof_matches_frozen_and_never_executes(tmp_path, checkout):
    marker = tmp_path / 'executed'
    initializer = tmp_path / 'bashrc'
    initializer.write_text(f'touch {marker}\n')
    source = f'''#!/usr/bin/env bash
# No function main(): the generator operates on each registered input.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
targets=("$root/api" "$root/client")
for target in "${{targets[@]}}"; do
    printf '%s\\n' "$(basename "$target")"
done
# Do not suppress this command with `2>/dev/null || true`.
touch {marker}
'''.encode()
    path = checkout / 'codegen.sh'
    path.write_bytes(source)
    env = dict(os.environ, BASH_ENV=str(initializer), ENV=str(initializer))
    live = metrics(checkout, env=env, discover=False)['files']['codegen.sh']
    assert live['issue'] is None and live['functions'] == []
    path.unlink()
    frozen = metrics(checkout, '--frozen', manifest(tmp_path, {'codegen.sh': source}), env=env, discover=False)
    assert frozen['codegen.sh'] == live
    assert not marker.exists()


def test_shell_measurement_never_reports_unknown_as_zero(checkout):
    cases = {
        'compact.sh': b'run(){ echo hello; }\n',
        'spaced.sh': b'run ( \t )\n# explain\n{ echo hello; }\n',
        'continued.sh': b'run(\\\n ) { echo hello; }\n',
        'keyword.sh': b'fun\\\nction run { echo hello; }\n',
        'quoted.sh': b'echo "a multiline string\n# closes here"; run() { :; }\n',
        'nested.sh': b'echo "$(function nested { :; }; nested)"\n',
        'broken.sh': b'if true; then\n',
        'heredoc.sh': b'cat <<EOF\nunterminated\n',
        'backtick.sh': b'echo "quoted text\n# `if then`"\n',
        'binary.sh': b'echo ok\0function f { :; }\n',
        'other.sh': b'#!/usr/bin/fish\nif true\n echo ok\nend\n',
        'large.sh': b'echo ok\n' * 20000,
    }
    for name, data in cases.items():
        (checkout / name).write_bytes(data)
    files = metrics(checkout)['files']
    for name in cases:
        assert files[name]['issue'] or files[name]['functions'], name


def test_shell_proof_budget_does_not_limit_fresh_changed_file_request(checkout):
    for number in range(150):
        (checkout / f'{number:03d}.sh').write_text(f'echo {number}\n')
    (checkout / 'duplicate.sh').write_bytes((checkout / '000.sh').read_bytes())
    files = metrics(checkout)['files']
    assert files['000.sh']['issue'] is None and files['duplicate.sh']['issue'] is None
    assert 'budget' in files['149.sh']['issue']
    selected = metrics(checkout, '--changed', '["149.sh"]')['files']['149.sh']
    assert selected['issue'] is None and selected['functions'] == []


def test_bash_parser_measures_identical_live_and_frozen_function_ranges(tmp_path, checkout):
    parser = shutil.which('ast-grep')
    if parser is None:
        pytest.skip('ast-grep unavailable')
    source = b'#!/usr/bin/env bash\nrun() {\n    # explanation\n    echo hello\n}\nstatus() ( exit 0 )\n'
    (checkout / 'gate.sh').write_bytes(source)
    args = ('--bash-parser', str(Path(parser).resolve()))
    live = metrics(checkout, *args, discover=False)['files']['gate.sh']
    assert live['issue'] is None
    assert [(row['name'], row['lines']) for row in live['functions']] == [('run', 3), ('status', 1)]
    assert metrics(checkout, *args, '--frozen', manifest(tmp_path, {'gate.sh': source}),
                   discover=False)['gate.sh'] == live
