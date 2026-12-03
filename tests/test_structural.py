"""Exercise live and frozen structural analysis with the actual installed Lizard."""
import hashlib
import json
import os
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
