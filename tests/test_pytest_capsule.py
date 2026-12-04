"""Exercise the real pytest adapter and Linux namespace boundary, without network installs."""
import importlib.metadata
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import venv

import pytest


MODULE = (Path(__file__).resolve().parents[1] / 'plugins/deadlion/omp/pytest-capsule.mjs').as_uri()
DRIVER = f'''import {{runPytestCapsule}} from {json.dumps(MODULE)};
const request = JSON.parse(process.argv[1]);
try {{ console.log(JSON.stringify(await runPytestCapsule(request))); }}
catch (error) {{ console.log(JSON.stringify({{error:error.message}})); }}'''


def offline_python(tmp_path_factory, request, distributed):
    """Install just the running pytest and its imports into an offline disposable venv."""
    prefix = tmp_path_factory.mktemp('runtime')
    request.addfinalizer(lambda: shutil.rmtree(prefix))
    venv.EnvBuilder(symlinks=True, system_site_packages=True).create(prefix)
    base_libs = [Path(sys.base_prefix, lib) for lib in ('lib', 'lib64')]
    site = next(prefix.glob('lib/python*/site-packages'))
    packages = ('pytest', '_pytest', 'py', 'pluggy', 'packaging', 'pygments', 'iniconfig', 'exceptiongroup', 'tomli')
    for name in packages + (('xdist', 'execnet') if distributed else ()):
        spec = importlib.util.find_spec(name)
        if not spec or not spec.origin:
            continue
        path = Path(spec.origin)
        if any(path.is_relative_to(base) for base in base_libs):
            continue
        if spec.submodule_search_locations is None:
            shutil.copy(path, site / path.name)
        else:
            shutil.copytree(path.parent, site / name, ignore=shutil.ignore_patterns('__pycache__'))
    for package in ('pytest-xdist', 'pluggy') if distributed else ('pluggy',):
        dist = importlib.metadata.distribution(package)
        for entry in dist.files:
            if entry.parts[0].endswith('.dist-info'):
                dest = site / entry
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(dist.locate_file(entry), dest)
    (prefix / 'private-sibling').write_text('not part of the runtime')
    for name in ('ruff', 'datamodel-codegen', 'extra-cli'):
        path = prefix / 'bin' / name
        path.write_text('#!/bin/sh\nexit 1\n')
        path.chmod(0o755)
    return prefix / 'bin/python'


@pytest.fixture(scope='module')
def python(tmp_path_factory, request):
    return offline_python(tmp_path_factory, request, distributed=False)


@pytest.fixture(scope='module')
def xdist_python(tmp_path_factory, request):
    return offline_python(tmp_path_factory, request, distributed=True)


def invoke(root, python, timeout=10000, services=None, codegen=None, args=None, serial_node=None):
    request = dict(root=str(root), python=str(python), args=args or ['-q', 'test_trial.py'],
                   options={'timeout': timeout})
    if serial_node:
        request['serialNode'] = serial_node
    if services is not None:
        request['services'] = services
    if codegen is not None:
        request['codegenPython'] = codegen
    result = subprocess.run(['node', '--input-type=module', '-e', DRIVER, json.dumps(request)],
                            capture_output=True, text=True, timeout=15)
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout)


def test_real_pytest_capsule_is_private_and_repeatable(tmp_path, python, monkeypatch):
    root = tmp_path / 'frozen'
    root.mkdir()
    monkeypatch.setenv('TELEGRAM_BOT_TOKEN', 'inherited-value-must-not-appear')
    monkeypatch.setenv('CAPSULE_PRIVATE_CANARY', 'inherited-value-must-not-appear')
    secret = tmp_path / 'private-sibling'
    secret.write_text('outside the frozen snapshot')
    (root / 'worker.py').write_text('def compute(): return 42\n')
    (root / 'test_trial.py').write_text(f'''
import os, re, sys, subprocess, resource
from pathlib import Path
import pytest
from worker import compute

def test_trial():
    assert compute() == 42
    assert Path.cwd() == Path('/work')
    assert not Path({str(secret)!r}).exists()
    assert not Path({str(python.parents[1] / 'private-sibling')!r}).exists()
    for tool in ('ruff', 'datamodel-codegen', 'extra-cli'):
        assert not (Path('/venv/bin') / tool).exists()
    assert not Path('/etc/passwd').exists()
    assert os.readlink('/proc/self/ns/net') != {os.readlink('/proc/self/ns/net')!r}
    assert 'CAPSULE_PRIVATE_CANARY' not in os.environ
    assert re.fullmatch(r'[0-9]+:[A-Za-z0-9_-]{{35}}', os.environ['TELEGRAM_BOT_TOKEN'])
    assert Path.home().is_dir() and str(Path.home()).startswith('/tmp/')
    assert subprocess.check_output([sys.executable, '-c', 'print(39+3)']).strip() == b'42'
    assert 0 < resource.getrlimit(resource.RLIMIT_AS)[1] <= (4 << 30)
    assert 0 < resource.getrlimit(resource.RLIMIT_CPU)[1] <= 120
    with pytest.raises(OSError): Path(pytest.__file__).write_text('changed')
    with pytest.raises(OSError): Path('worker.py').write_text('changed')
    Path('/tmp/once').touch(exist_ok=False)
''')
    for _ in range(2):
        result = invoke(root, python)
        assert result['code'] == 0, result
        assert '1 passed' in result['stdout']
        assert result['pytestReport']['items']['test_trial.py::test_trial']['phases']['call'] == 'passed'
    assert sorted(p.name for p in root.iterdir()) == ['test_trial.py', 'worker.py']


def test_real_failure_and_timeout(tmp_path, python):
    trial = tmp_path / 'test_trial.py'
    trial.write_text('def test_wrong(): assert 2 + 2 == 5\n')
    result = invoke(tmp_path, python)
    assert result['code'] == 1 and '1 failed' in result['stdout'], result
    trial.write_text('def test_hang():\n import time\n time.sleep(60)\n')
    assert 'timeout' in invoke(tmp_path, python, timeout=500)['error']


def test_unpinned_interpreter_is_not_run(tmp_path):
    assert 'absolute' in invoke(tmp_path, 'python3')['error']


def test_codegen_refuses_missing_tools_and_interpreter_substitution(tmp_path):
    prefix = tmp_path / 'venv'
    venv.EnvBuilder(symlinks=True).create(prefix)
    python = prefix / 'bin/python'
    st = python.stat()
    identity = [str(n) for n in (st.st_dev, st.st_ino, st.st_size, st.st_ctime_ns)]
    pin = {'path': str(python), 'real': str(python.resolve()), 'identity': identity}
    assert 'RECORD' in invoke(tmp_path, python, codegen=pin)['error']
    pin['identity'] = ['0'] * 4
    assert 'Approved executable changed' in invoke(tmp_path, python, codegen=pin)['error']


def test_copied_pin_and_project_names_do_not_replace_runner(tmp_path, python):
    pin = python.with_name('copied-pin')
    shutil.copy2(python, pin)
    root = tmp_path / 'frozen'
    root.mkdir()
    for name in ('pytest.py', 'pytest_revision_report.py'):
        (root / name).write_text('raise RuntimeError("untrusted runner")\n')
    (root / 'test_trial.py').write_text(
        f'import os\ndef test_pin(): assert os.stat("/proc/self/exe").st_ino == {pin.stat().st_ino}\n')
    result = invoke(root, pin)
    assert result['code'] == 0, result
    assert result['pytestReport']['items']['test_trial.py::test_pin']['phases']['call'] == 'passed'


@pytest.mark.parametrize('postgres', [False, True])
def test_only_disposable_unix_services_cross_network_boundary(tmp_path, python, postgres):
    import socket
    import tempfile
    root = tmp_path / 'frozen'
    root.mkdir()
    db = 'postgresql://deadlion@/deadlion?host=/run/deadlion-services' if postgres else None
    redis = None if postgres else 'unix:///run/deadlion-services/redis.sock?db=0'
    socket_name = '.s.PGSQL.5432' if postgres else 'redis.sock'
    (root / 'test_trial.py').write_text(f'''
import os, socket
from pathlib import Path
import pytest
def test_services():
    assert os.environ.get('DATABASE_URL') == {db!r}
    assert os.environ.get('REDIS_URL') == {redis!r}
    assert 'UNAPPROVED' not in os.environ
    with pytest.raises(OSError): Path('/run/deadlion-services/new').touch()
    with socket.socket(socket.AF_UNIX) as client:
        client.connect('/run/deadlion-services/' + {socket_name!r})
        client.sendall(b'trial')
''')
    # Unix-domain sockets have a short sun_path limit, independent of pytest's tmp_path.
    with tempfile.TemporaryDirectory(dir='/tmp') as sockets, socket.socket(socket.AF_UNIX) as server:
        server.bind(sockets + '/' + socket_name)
        server.listen(1)
        services = dict(sockets=sockets, databaseUrl=db, redisUrl=redis, env={'UNAPPROVED': 'value'})
        result = invoke(root, python, services=services)
        assert result['code'] == 0, result
        client, _ = server.accept()
        with client:
            assert client.recv(5) == b'trial'


def test_kernel_reaps_detached_child_that_inherited_trial_output(tmp_path, python):
    (tmp_path / 'test_trial.py').write_text('''
import subprocess, sys
def test_child(capfd):
    with capfd.disabled():
        subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'], start_new_session=True)
''')
    # Without PID namespace teardown the sleeper holds the controller's pipe open
    # across pytest's normal exit and the bounded invocation cannot succeed.
    result = invoke(tmp_path, python, timeout=5000)
    assert result.get('code') == 0, result


def test_unexpected_service_files_are_not_exposed(tmp_path, python):
    sockets = tmp_path / 'sockets'
    sockets.mkdir()
    (sockets / '.env').write_text('outside the allowed interface')
    assert 'Unexpected entry' in invoke(tmp_path, python, services={'sockets': str(sockets)})['error']


def test_service_socket_from_shared_directory_is_not_a_capability(tmp_path, python):
    import socket
    import tempfile
    with tempfile.TemporaryDirectory(dir='/tmp') as directory, socket.socket(socket.AF_UNIX) as server:
        os.chmod(directory, 0o755)
        server.bind(directory + '/redis.sock')
        services = {'sockets': directory, 'redisUrl': 'unix:///run/deadlion-services/redis.sock?db=0'}
        assert 'private' in invoke(tmp_path, python, services=services).get('error', '')


@pytest.mark.parametrize('case', ['pass', 'fail', 'crash', 'empty', 'deselect'])
def test_xdist_phase_evidence(tmp_path, xdist_python, case):
    node = 'test_trial.py::test_trial'
    (tmp_path / 'pytest.ini').write_text('[pytest]\npythonpath = .\naddopts = -n2 --max-worker-restart=0\n')
    for name in ('pytest.py', 'pytest_revision_report.py'):
        (tmp_path / name).write_text('raise RuntimeError("untrusted runner")\n')
    body = {'pass': 'assert worker_id in ("gw0", "gw1")', 'fail': 'assert 2 == 1',
            'crash': '__import__("os")._exit(42)'}.get(case, 'pass')
    source = f'def test_trial(worker_id):\n    {body}\n'
    (tmp_path / 'test_trial.py').write_text('' if case == 'empty' else source)
    args = ['test_trial.py'] if case == 'empty' else [node]
    if case == 'deselect':
        args.extend(['-k', 'nonexistent'])
    result = invoke(tmp_path, xdist_python, args=args)
    report = result['pytestReport']
    assert report is not None, result
    if case in ('empty', 'deselect'):
        assert result['code'] == report['exit'] == 5 and not report['items']
        assert report['deselected'] == ([node] if case == 'deselect' else [])
    elif case == 'crash':
        assert result['code'] and report['rejected']
    else:
        assert result['code'] == report['exit'] == (case == 'fail')
        assert report['rejected'] is None and report['marked'] is None
        record = report['items'][node]
        assert record['definition'] == node
        assert record['phases'] == {'setup': 'passed', 'call': 'failed' if case == 'fail' else 'passed',
                                    'teardown': 'passed'}
        if case == 'fail':
            assert record['failedCall'] and record['assertSpan'][0] == 2


@pytest.mark.parametrize('explicit', [False, True])
def test_bound_invariant_worker_policy(tmp_path, xdist_python, explicit):
    node = 'test_trial.py::test_trial'
    (tmp_path / 'pytest.ini').write_text('[pytest]\naddopts = -n auto --maxprocesses=2\n')
    expected = 'worker_id.startswith("gw")' if explicit else 'worker_id == "master"'
    (tmp_path / 'test_trial.py').write_text(f'def test_trial(worker_id):\n    assert {expected}\n')
    args = ['-n2', node] if explicit else ['-v', node]
    result = invoke(tmp_path, xdist_python, args=args, serial_node=node)
    report = result['pytestReport']
    assert result['code'] == report['exit'] == 0, result
    assert report['rejected'] is None
    assert report['items'][node]['phases'] == dict.fromkeys(('setup', 'call', 'teardown'), 'passed')
    assert report.get('workerPolicy') == (None if explicit else {'mode': 'serial', 'workers': 0, 'node': node})


@pytest.mark.parametrize('distribution', ['load', 'each'])
def test_xdist_merges_disjoint_runs_only(tmp_path, xdist_python, distribution):
    (tmp_path / 'test_trial.py').write_text(
        'import pytest\n@pytest.mark.parametrize("value", [1, 2])\n'
        'def test_trial(value, worker_id): assert value and worker_id.startswith("gw")\n')
    result = invoke(tmp_path, xdist_python, args=['-n2', '--dist', distribution, 'test_trial.py'])
    report = result['pytestReport']
    assert result['code'] == report['exit'] == 0, result
    if distribution == 'each':
        assert 'repeated execution' in report['rejected']
    else:
        assert report['rejected'] is None
        expected = {'definition': 'test_trial.py::test_trial',
                    'phases': dict.fromkeys(('setup', 'call', 'teardown'), 'passed')}
        assert report['items'] == {f'test_trial.py::test_trial[{value}]': expected for value in [1, 2]}


def test_bound_invariant_without_xdist(tmp_path, python):
    node = 'test_trial.py::test_trial'
    (tmp_path / 'test_trial.py').write_text('def test_trial(pytestconfig): assert not pytestconfig.pluginmanager.hasplugin("xdist")\n')
    result = invoke(tmp_path, python, args=['-v', node], serial_node=node)
    report = result['pytestReport']
    assert report is not None, result
    assert result['code'] == report['exit'] == 0
    assert report['items'][node]['phases'] == dict.fromkeys(('setup', 'call', 'teardown'), 'passed')
