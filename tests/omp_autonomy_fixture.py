"""Offline OMP installation and public-interface probes for the autonomy smoke."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess

from omp_engineering_smoke import PLUGIN, fixture
from omp_public_command import command


def installed(root, server):
    profile, source = fixture.setup(root, server.server_port)
    config = profile / 'config.yml'
    config.write_text(config.read_text() + 'startup:\n  setupWizard: false\n')
    # Retain the runtime bus for systemd-run --user benchmark isolation, never host profile paths.
    env = {k: v for k, v in os.environ.items() if k == 'XDG_RUNTIME_DIR' or not k.startswith(('DL_', 'PI_', 'OMP_', 'XDG_'))}
    env.update(HOME=str(root), PI_CONFIG_DIR='.omp', PI_CODING_AGENT_DIR=str(profile),
               XDG_STATE_HOME=str(root / 'state'), FIXTURE_API_KEY='unused', DL_OMP_MANAGED_SESSION='1')
    catalog = root / 'catalog'
    shutil.copytree(PLUGIN, catalog / 'plugins/deadlion', ignore=shutil.ignore_patterns('__pycache__'))
    version = load(PLUGIN / '.claude-plugin/plugin.json')['version']
    (catalog / '.claude-plugin').mkdir()
    (catalog / '.claude-plugin/marketplace.json').write_text(json.dumps({'name': 'deadlion-studio',
        'owner': {'name': 'Offline smoke'}, 'plugins': [{'name': 'deadlion', 'version': version,
        'source': './plugins/deadlion'}]}))

    def plugin(*args):
        return subprocess.check_output(['omp', 'plugin', *args], cwd=source, env=env,
                                       text=True, stderr=subprocess.STDOUT, timeout=24)

    identity = 'deadlion@deadlion-studio'
    plugin('marketplace', 'add', str(catalog))
    plugin('install', '--scope=user', identity)
    row, = json.loads(plugin('list', '--json'))['marketplace']
    entry, = row['entries']
    path = Path(entry['installPath'])
    assert row['id'] == identity and entry['version'] == version and path.resolve().is_relative_to(root), row
    assert (path / 'omp/task-verification.mjs').read_bytes() == (PLUGIN / 'omp/task-verification.mjs').read_bytes()
    return source, env, path


def commit(source, message):
    fixture.git(source, 'add', '.')
    fixture.git(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', message)


def components(source):
    apps = {'backend': ('logic', 'answer = 42\nprint(answer)\n', '42'),
            'frontend': ('view', "title = 'Catalog'\nprint(f'<h1>{title}</h1>')\n", '<h1>Catalog</h1>')}
    for name, (module, body, expected) in apps.items():
        directory = source / name
        directory.mkdir()
        (directory / f'{module}.py').write_text(body)
        (directory / 'behavior.cjs').write_text(
            "const test = require('node:test');\nconst assert = require('node:assert/strict');\n"
            "const run = file => require('node:child_process').execFileSync('python3', ['-B', file], {encoding:'utf8'}).trim();\n"
            f"test('application output', () => assert.equal(run('{module}.py'), {json.dumps(expected)}));\n")
        (directory / 'Makefile').write_text('test:\n\t@echo ' + name + ' >> "$$HOME/invocations"\n'
                                           '\t@node --test --test-reporter=tap --test-reporter-destination=stdout '
                                           f'--test-reporter=junit --test-reporter-destination="$$HOME/{name}.xml" behavior.cjs\n')
    commit(source, 'existing applications and independent scoped checks')


def recommendation(text):
    match = re.search(r'^(/deadlion setup approve [0-9a-f]{64} (\{.*\}))$', text, re.M)
    assert match, 'missing actionable public setup proposal: ' + text
    return match[1], json.loads(match[2])


def discovery(source, env):
    text = command(source, env, '/deadlion setup')
    proposal, scopes = recommendation(text)
    assert sorted(scopes.values()) == [['backend'], ['frontend']] and 'make' in text and 'test' in text, text
    # Change discovery inputs without running either project command.
    path = source / 'frontend/Makefile'
    original = path.read_bytes()
    path.write_bytes(original + b'\n# Reviewed configuration changed.\n')
    refused = command(source, env, proposal)
    fresh, _ = recommendation(refused)
    assert 'changed' in refused.lower() and fresh != proposal and 'tools approved' not in refused.lower(), refused
    assert not (Path(env['HOME']) / 'invocations').exists()
    assert not list(Path(env['XDG_STATE_HOME'], 'deadlion/projects').glob('*.json')), 'stale proposal persisted authority'
    path.write_bytes(original)
    return {paths[0]: key for key, paths in scopes.items()}


def load(path):
    return json.loads(Path(path).read_bytes())


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def run(inst, source, env, server, steps, prompt, seconds=45, session=None):
    server.steps, server.context, server.calls, server.contracts = steps, [], 0, False
    argv = [inst / 'omp/dl-omp', '--offline', '--seconds', str(seconds)]
    if session:
        argv += ['--resume', session]
    p = subprocess.run([*argv, prompt], cwd=source, env=env, capture_output=True, text=True, timeout=seconds+8)
    verdict = json.loads(p.stdout)
    assert p.returncode == (0 if verdict['state'] == 'VERIFIED' else 2), (verdict, p.stderr)
    assert 'deadline' not in verdict.get('reason', '').lower(), verdict
    return verdict


def payloads(request):
    for row in request['messages']:
        if row['role'] != 'tool':
            continue
        content = row.get('content')
        if isinstance(content, list):
            content = ''.join(x.get('text', '') for x in content if isinstance(x, dict))
        try:
            value = json.loads(content)
        except (ValueError, TypeError):
            continue
        if isinstance(value, dict):
            yield value
