"""Run an operator slash command and return the notifications actually shown by OMP."""
import json
import queue
import subprocess
import threading
import time


def command(source, env, message, session=None, timeout=24):
    argv = ['omp', '--offline', '--no-judge', '--no-spotlight', '--mode', 'rpc']
    if session:
        argv.extend(['--resume', str(session)])
    with subprocess.Popen(argv, cwd=source, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, text=True) as process:
        events = queue.Queue()

        def receive():
            try:
                for line in process.stdout:
                    events.put(json.loads(line))
            finally:
                events.put(None)

        reader = threading.Thread(target=receive, daemon=True)
        reader.start()
        deadline = time.monotonic() + timeout
        notifications = []
        try:
            while True:
                event = events.get(timeout=max(0, deadline - time.monotonic()))
                if event is None:
                    raise AssertionError(f'OMP exited before completing {message!r}: {notifications}')
                if event['type'] == 'ready':
                    process.stdin.write(json.dumps({'type': 'prompt', 'id': 'operator', 'message': message}) + '\n')
                    process.stdin.flush()
                if event['type'] == 'extension_ui_request' and event.get('method') == 'notify':
                    notifications.append(event['message'])
                if event['type'] == 'prompt_result' and event.get('id') == 'operator':
                    assert event['status'] == 'completed' and not event.get('agentInvoked'), event
                    assert notifications, f'No operator notification for {message!r}'
                    return '\n'.join(notifications)
        finally:
            process.terminate()
            try:
                process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
            reader.join(timeout=1)
