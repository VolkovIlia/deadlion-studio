"""Real /plan keyboard input, local draft, native approval and a resumed execution turn."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
from http.server import HTTPServer

import pexpect

from omp_engineering_smoke import PLUGIN, Transport, fixture


PROBE = '''import {appendFileSync} from 'node:fs';
export default function probe(pi) {
  const log = row => appendFileSync(process.env.DL_TEST_TRACE, JSON.stringify(row)+'\\n');
  pi.on('session_start', (_,ctx) => ctx.ui.notify('Native fixture ready','info'));
  pi.on('mode_changed', e => log(['mode', e.state.plan.status]));
  pi.on('plan_review_requested', (e,ctx) => log(['approval', e.planContent,
    ctx.resolvePlanReview(e.reviewId,'execute')]));
  pi.on('session_stop', (_,ctx) => {
    const mode = ctx.sessionManager.getBranch().findLast(x => x.type==='mode_change');
    if (mode?.data?.approvedPlanFilePath) {
      log(['execution', ctx.sessionManager.getSessionFile(), mode.data.approvedPlanFilePath]);
      ctx.ui.notify('Native execution stopped','info');
    }
  });
}'''


def steps(_step, request):
    last = request['messages'][-1]
    text = str(last.get('content'))
    if any(marker in text for marker in ('Ephemeral side-channel turn', '<title-request>', '<composer-prediction>')):
        return
    if last['role'] == 'user' and 'Inspect the candidate file.' in text:
        return 'write', {'path': 'local://fixture-plan.md', 'content': '# Fixture\nRead the candidate file.'}
    if last['role'] == 'tool' and 'Successfully wrote' in text:
        names = {t['function']['name'] for t in request['tools']}
        return ('propose', {'title': 'fixture'}) if 'propose' in names else ('bash', {'command': 'propose fixture'})
    if last['role'] == 'user' and 'fixture-plan.md' in text:
        return 'todo', {'op': 'init', 'items': ['Inspect candidate']}
    if last['role'] == 'tool' and 'Inspect candidate [in_progress]' in text:
        return 'read', {'path': 'candidate'}
    if last['role'] == 'tool' and '1:baseline' in text:
        return 'todo', {'op': 'done', 'task': 'Inspect candidate'}


def results(context):
    return [str(last['content']) for row in context if (last := json.loads(row)[-1])['role'] == 'tool']


def smoke(root, server):
    profile, source = fixture.setup(root, server.server_port)
    with (profile / 'config.yml').open('a') as config:
        config.write('startup:\n  setupWizard: false\n')
    probe = root / 'observe.mjs'
    probe.write_text(PROBE)
    trace, verdict = root / 'trace.jsonl', root / 'verdict.json'
    env = {k: v for k, v in os.environ.items() if not k.startswith(('DL_', 'PI_', 'OMP_', 'XDG_'))}
    env.update(HOME=str(root), PI_CONFIG_DIR='.omp', PI_CODING_AGENT_DIR=str(profile),
               XDG_STATE_HOME=str(root / 'state'), FIXTURE_API_KEY='fixture', TERM='xterm-256color',
               DL_TEST_TRACE=str(trace), DL_VERDICT_FILE=str(verdict))
    args = ['--offline', '--no-judge', '--no-spotlight', '-e', str(PLUGIN / 'omp/performance.mjs'), '-e', str(probe)]
    server.steps, server.context, server.calls, server.contracts = steps, [], 0, False
    proc = pexpect.spawn('omp', args, cwd=str(source), env=env, dimensions=(36, 120), encoding='utf-8', timeout=24)
    try:
        proc.expect_exact('Native fixture ready')
        proc.send('/plan Inspect the candidate file.\r')
        proc.expect_exact('Native execution stopped')
    finally:
        proc.terminate(force=True)
    rows = [json.loads(line) for line in trace.read_text().splitlines()]
    assert ['mode', 'active'] in rows and ['approval', '# Fixture\nRead the candidate file.', True] in rows, rows
    session = next(row[1] for row in rows if row[0] == 'execution')
    observed = results(server.context)
    assert any('Inspect candidate [in_progress]' in text for text in observed) and any('1:baseline' in text for text in observed), observed
    server.steps = {server.calls: ('read', {'path': 'candidate'})}
    previous = server.calls
    subprocess.run(['omp', *args, '--resume', session, '-p', 'Read candidate again.'], cwd=source,
                   env=env, check=True, capture_output=True, timeout=25)
    assert any('1:baseline' in text for text in results(server.context[previous:])), server.context[previous:]
    assert all('Use the autonomous OMP workflow' not in row for row in server.context)
    assert not verdict.exists() and not list((root / 'state/deadlion').glob('*/task.json'))
    assert fixture.git(source, 'status', '--porcelain') == ''


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as tmp, HTTPServer(('127.0.0.1', 0), Transport) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            smoke(Path(tmp), server)
        finally:
            server.shutdown()
