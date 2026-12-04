"""Real OMP RPC: a slow preparation must not replace or replay user input."""
from http.server import HTTPServer
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading

from omp_autoresearch_smoke import setup
from omp_engineering_smoke import PLUGIN, Transport, neighbour, trial


def scenario(root, server, collect):
    profile, source = setup(root, server.server_port)
    trace = root / 'events.jsonl'
    neighbour(profile, trace)
    with (profile / 'config.yml').open('a') as out:
        out.write('startup:\n  setupWizard: false\n')
    policy = root / 'policy.json'
    policy.write_text(json.dumps({'testsScope': ['candidate'], 'tests': ['python3', '-I', '-c',
        "from pathlib import Path; assert Path('candidate').read_text()=='prepared\\n'"]}))
    env = {**os.environ, 'HOME': str(root), 'PI_CONFIG_DIR': str(root / '.omp'),
           'XDG_STATE_HOME': str(root / 'state'), 'PI_CODING_AGENT_DIR': str(profile),
           'DL_ENGINEERING_POLICY': str(policy), 'DL_TEST_TRACE': str(trace),
           'DL_STARTUP_SLICE_MS': '1', 'FIXTURE_API_KEY': 'unused'}
    subprocess.run(['omp', 'plugin', 'link', str(PLUGIN)], cwd=source, env=env, check=True, capture_output=True)
    prompt = 'Implement the change to candidate requested in the attached brief: write prepared.'
    observations = []

    def steps(index, request):
        messages = json.dumps(request['messages'])
        if index == 0:
            observations.append(('original', messages.count(prompt), 'preparing this request' in messages))
            if collect:
                tools = {row['function']['name']: row['function'] for row in request['tools']}
                observations.append(('native', 'prepare' in json.dumps(tools.get('deadlion_verify', {}))))
                return 'write', {'path': 'premature', 'content': 'must not exist'}
            return None  # No cooperation: the real stop continuation must deliver the decision.
        if collect and index == 1:
            observations.append(('blocked', 'preparing this request' in json.dumps(request['messages'][-1])))
            return 'deadlion_verify', {'action': 'prepare'}
        if 'Effective policy:' in messages and 'edited' not in observations:
            observations.append('edited')
            return 'write', {'path': 'candidate', 'content': 'prepared\n'}

    try:
        report = trial(source, env, server, steps, 'VERIFIED', None, prompt=prompt, seconds=15)
    except AssertionError as error:
        raise AssertionError((observations, server.context[-1][-2000:], trace.read_text().splitlines()[-8:])) from error
    assert ('original', 1, True) in observations and 'edited' in observations, observations
    if collect:
        assert ('native', True) in observations, observations
        assert ('blocked', True) in observations and not (source / 'premature').exists(), observations
    assert report['paths'] == ['candidate']
    starts = [e for e in map(json.loads, trace.read_text().splitlines()) if e[:2] == ['before_agent_start', 'main']]
    assert starts and len({event[3] for event in starts}) == 1, starts
    assert all(context.count(prompt) == 1 for context in server.context), 'user prompt replayed or lost'
    tasks = list((root / 'state/deadlion').glob('*/task.json'))
    assert len(tasks) == 1 and json.loads(tasks[0].read_bytes())['goal'] == prompt


if __name__ == '__main__':
    with HTTPServer(('127.0.0.1', 0), Transport) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        for collect in (True, False):
            with tempfile.TemporaryDirectory() as tmp:
                scenario(Path(tmp), server, collect)
