"""A single RPC prompt must take a delegated, pending worker through final acceptance."""
import json
from pathlib import Path
import time
from threading import Event, Thread

from omp_autonomy_fixture import commit, load, run
from omp_autonomy_operations import rpc
from omp_stability_smoke import write


ARTIFACT = 'answer.json'
CANDIDATE = '{\n  "answer": 42\n}\n'
CHECK = '''import json
from pathlib import Path
import time

text = Path('answer.json').read_text()
if text.startswith('{\\n'):
    # Only the changed artifact waits. The baseline runs the same oracle.
    release = Path.home() / 'release'
    deadline = time.monotonic() + 30
    while not release.exists():
        if time.monotonic() >= deadline:
            raise TimeoutError('artifact check was never released')
        time.sleep(.05)
assert json.loads(text) == {'answer': 42}
'''


def seed(source):
    requirement = 'The answer artifact decodes to exactly the expected result.'
    argv = ['python3', 'check_answer.py']
    (source / ARTIFACT).write_text('{"answer":42}\n')
    (source / argv[1]).write_text(CHECK)
    (source / 'plan.md').write_text(
        '# Campaign\nStatus: approved\n\n### T1: Format the answer\nFiles: answer.json\n'
        f'Change: Pretty-print the answer\nTest: {requirement}\nVerify: {" ".join(argv)}\n'
        'Depends: —\n- [ ] done\n')
    commit(source, 'approve answer artifact and its executable check')
    policy = source.parent / 'policy.json'
    policy.write_text(json.dumps({
        'autonomousPlanChecks': {'root': str(source.resolve()), 'plan': 'plan.md', 'scripts': [argv]},
        'checks': [{'name': 'answer', 'type': 'artifact', 'scope': [ARTIFACT], 'requirement': requirement, 'argv': argv}],
        'operationSeconds': 40, 'maxCorrections': 0}))
    return policy


def steps(index, request):
    if index == 1:
        return write(ARTIFACT, CANDIDATE)
    args = {0: {'action': 'campaign', 'path': 'plan.md'}, 2: {'action': 'operation', 'op': 'start'}}.get(index)
    if args:
        if any(tool['function']['name'] == 'deadlion_verify' for tool in request['tools']):
            return 'deadlion_verify', args
        return 'bash', {'command': f"deadlion_verify -j '{json.dumps(args)}'"}
    # The model ends its turn; it never polls, collects, or requests another operation.


def await_verdict(path, expected, server):
    deadline = time.monotonic() + 35
    verdict = {}
    while time.monotonic() < deadline:
        if path.exists():
            verdict = load(path)
            if verdict.get('state') == expected:
                return verdict
            if verdict.get('state') in {'INCOMPLETE', 'CANCELLED', 'WAITING'}:
                break
        time.sleep(.05)
    raise AssertionError((f'Expected {expected}', verdict, server.context[-1][-1200:] if server.context else None))


def worker_wake(source, env, _plugin, server):
    policy = seed(source)
    verdict_file = source.parent / 'wake-verdict.json'
    env = {**env, 'DL_ENGINEERING_POLICY': str(policy), 'DL_VERDICT_FILE': str(verdict_file)}
    state_root = Path(env['XDG_STATE_HOME'], 'deadlion')
    server.steps, server.context, server.calls, server.contracts = steps, [], 0, False
    with rpc(source, env) as (send, _until):
        send('work', 'Implement and verify the full plan.md autonomously.')
        pending = await_verdict(verdict_file, 'PENDING', server)
        assert pending['scope'] == 'milestone' and pending['milestone'] == 'T1', pending
        op = pending['report']['operation']
        record = state_root / pending['task'] / 'operations' / (op['id'] + '.json')
        assert op['state'] == 'PENDING' and load(record)['status'] == 'PENDING', op
        (source.parent / 'release').touch()  # Release the check, not the agent.
        verdict = await_verdict(verdict_file, 'VERIFIED', server)
        assert verdict['scope'] == 'mission' and verdict['mission'] == pending['mission'], verdict
    current_path, = (state_root / 'refactoring').glob('*/plan-state.json')
    campaign, worker = load(current_path), load(record)
    assert campaign['id'] == verdict['mission'] and campaign['status'] == 'COMPLETED' and campaign['checkCatalog']
    elapsed = worker['finished'] - worker['started']
    assert worker['collected'] and elapsed > 4000, worker
    milestone = campaign['results']['T1']
    assert milestone['task'] == pending['task'] and milestone['receipt'] == worker['report']['receipt'], milestone
    final = load(verdict['report']['receipt'])
    assert final['status'] == 'PASS' and final['source'] == milestone['source'] == campaign['checkpoint']
    assert final['receiptScope']['kind'] == 'CHANGED_SCOPE' and (source / ARTIFACT).read_text() == CANDIDATE
    print(f'One RPC prompt: T1 worker {elapsed} ms, receipt collected; mission verified.', flush=True)


def supervised_wake(source, env, plugin, server):
    policy = seed(source)
    state = Path(env['XDG_STATE_HOME'], 'deadlion')
    stop = Event()

    def release():
        while not stop.wait(.1):
            for path in state.glob('*/operations/*.json'):
                worker = load(path)
                if worker['status'] == 'PENDING' and time.time() * 1000 - worker['started'] > 5500:
                    (source.parent / 'release').touch()
                    return

    thread = Thread(target=release)
    thread.start()
    try:
        verdict = run(plugin, source, {**env, 'DL_ENGINEERING_POLICY': str(policy)}, server, steps,
                      'Implement and verify the full plan.md autonomously.', 60)
        assert verdict['state'] == 'VERIFIED' and verdict['scope'] == 'mission', verdict
        worker, = state.glob('*/operations/*.json')
        assert load(worker)['collected'] and load(verdict['report']['receipt'])['receiptScope']['kind'] == 'CHANGED_SCOPE'
    finally:
        stop.set()
        thread.join()
