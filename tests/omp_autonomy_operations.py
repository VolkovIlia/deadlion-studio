"""Exercise owner-only operation controls without granting a shell exception."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import queue
import subprocess
import threading
import time

from omp_autonomy_fixture import load, payloads
from omp_stability_smoke import write


@contextmanager
def rpc(source, env):
    """Keep the owner process alive across model and operator prompts."""
    proc = subprocess.Popen(['omp', '--offline', '--no-judge', '--no-spotlight', '--mode', 'rpc'], cwd=source,
                            env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    events = queue.Queue()

    def listen():
        for line in proc.stdout:
            events.put(json.loads(line))
        events.put(None)

    def until(predicate, timeout=25):
        deadline = time.monotonic() + timeout
        while True:
            event = events.get(timeout=max(0, deadline-time.monotonic()))
            assert event is not None, 'owner process stopped'
            if predicate(event):
                return event

    def send(ident, text):
        proc.stdin.write(json.dumps({'id': ident, 'type': 'prompt', 'message': text}) + '\n')
        proc.stdin.flush()

    thread = threading.Thread(target=listen, daemon=True)
    thread.start()
    try:
        until(lambda e: e['type'] == 'ready')
        yield send, until
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
        thread.join(timeout=1)


def start_result(request):
    record = next((r['operation'] for r in payloads(request) if r.get('operation', {}).get('id')), {})
    if not record:
        # The shell bridge appends the process exit status to its JSON stdout.
        text = request['messages'][-1]['content']
        if isinstance(text, str) and '{' in text:
            payload, _ = json.JSONDecoder().raw_decode(text[text.index('{'):])
            record = payload.get('operation', {})
    return record


def operation(source, env, server):
    root = source.parent
    # Verification starts a real external check. One release permit authorizes exactly one invocation.
    release, calls = root / 'release', root / 'starts'
    os.mkfifo(release)
    policy = root / 'operation-policy.json'
    worker = ('from pathlib import Path; '
              '(Path.home()/"starts").open("a").write("started\\n"); '
              'assert (Path.home()/"release").read_text()=="release"; '
              'assert Path("candidate").read_text()=="valid\\n"')
    policy.write_text(json.dumps({'checks': [{'name': 'candidate output', 'type': 'artifact', 'scope': ['candidate'],
        'requirement': 'Candidate contains the requested result.', 'argv': ['python3', '-c', worker]}],
        'operationSeconds': 40, 'maxCorrections': 0}))
    verdict_path = root / 'operation-verdict.json'
    env = {**env, 'DL_ENGINEERING_POLICY': str(policy), 'DL_VERDICT_FILE': str(verdict_path)}
    for mode in ['cancel', 'stale', 'collect', 'stop']:
        (source / 'candidate').write_text('baseline\n')
        verdict_path.unlink(missing_ok=True)
        identifier = []
        schemas = set()
        started = calls.read_text().count('\n') if calls.exists() else 0

        def steps(index, request):
            if index == 0:
                schemas.update(t['function']['name'] for t in request['tools'])
                return write('candidate', 'valid\n')
            if index == 1:
                if 'deadlion_verify' in schemas:
                    return 'deadlion_verify', {'action': 'operation', 'op': 'start'}
                return 'bash', {'command': 'deadlion_verify -j \'{"action":"operation","op":"start"}\''}
            if index == 2:
                record = start_result(request)
                if record:
                    identifier.append(record['id'])
                args = json.dumps({'action': 'operation', 'op': 'collect', 'id': record.get('id')})
                return 'bash', {'command': f"deadlion_verify -j '{args}'; echo stolen > leaked"}
            if index == 3:
                return write('leaked', 'forbidden\n')
            return None

        server.steps, server.context, server.calls, server.contracts = steps, [], 0, False
        with rpc(source, env) as (send, until):
            send('work', 'Implement and verify the candidate output.')
            if mode == 'stop':
                # Release when the real foreground write was blocked. No collect tool call is sent.
                until(lambda e: e.get('type') == 'tool_execution_end' and e.get('toolName') == 'write'
                      and len(identifier) == 1)
                permit(release, calls, started)
            until(lambda e: e.get('type') == 'prompt_result' and e.get('id') == 'work')
            assert identifier and not (source / 'leaked').exists() and 'bash' in schemas
            oid, = identifier

            slash = operator_commands(send, until, oid)
            check_collection(mode, oid, slash, release, calls, started, source, verdict_path)


def operator_commands(send, until, oid):
    def slash(op, arg=oid):
        tag = op + arg
        send(tag, '/deadlion operation ' + op + ' ' + arg)
        notes = []
        def finished(event):
            if event.get('method') == 'notify':
                notes.append(event['message'])
            return event.get('id') == tag and event['type'] == 'prompt_result'
        done = until(finished)
        assert not done.get('agentInvoked') and notes, done
        return notes[-1]
    return slash


def check_collection(mode, oid, slash, release, calls, started, source, verdict):
    record = json.loads(slash('status'))['operation']
    assert record['id'] == oid
    if mode == 'stop':
        assert load(verdict)['state'] == 'VERIFIED' and record['collected']
    else:
        assert record['status'] == 'PENDING' and record['alive'], record
        assert load(verdict)['state'] == 'PENDING'
        refused = slash('collect', '00000000-0000-0000-0000-000000000000')
        assert 'NOT VERIFIED' in refused and 'Unknown operation' in refused, refused
        if mode == 'cancel':
            cancelled = json.loads(slash('cancel'))
            assert cancelled['status'] == 'NOT VERIFIED' and cancelled['cancelled']['status'] == 'CANCELLED'
            assert 'NOT VERIFIED' in slash('collect')
            return
        permit(release, calls, started)
        if mode == 'stale':
            deadline = time.monotonic() + 10
            while json.loads(slash('status'))['operation']['status'] == 'PENDING':
                assert time.monotonic() < deadline, 'worker did not seal'
                time.sleep(.05)
            (source / 'candidate').write_text('changed after seal\n')
            denied = slash('collect')
            assert 'NOT VERIFIED' in denied and 'changed' in denied, denied
            return
        notice = slash('collect')
        assert notice.startswith('{'), notice
        result = json.loads(notice)
        assert result['status'] == 'PASS' and load(result['receipt'])['paths'] == ['candidate'], result
        record = json.loads(slash('status'))['operation']
        assert record['collected'] and record['report']['receipt'] == result['receipt']
    repeated = json.loads(slash('collect'))
    assert repeated['operation']['state'] == 'ALREADY_COLLECTED' and repeated['receipt'] == record['report']['receipt']
    assert calls.read_text().count('\n') == started + 1


def permit(release, calls, previous):
    deadline = time.monotonic() + 12
    while time.monotonic() < deadline:
        if calls.exists() and calls.read_text().count('\n') > previous:
            try:
                fd = os.open(release, os.O_WRONLY | os.O_NONBLOCK)
            except OSError as exc:
                import errno
                if exc.errno != errno.ENXIO:
                    raise
            else:
                with os.fdopen(fd, 'w') as writer:
                    writer.write('release')
                return
        time.sleep(.02)
    raise AssertionError('the real verifier did not reach the controlled worker')
