"""Real offline Marketplace → public setup → gated DAG → current-byte comparison."""
import argparse
from contextlib import nullcontext
from http.server import HTTPServer
import json
import os
from pathlib import Path
import tempfile
import threading

from omp_autonomy_fixture import (command, commit, components, digest, discovery, installed,
                                  load, payloads, recommendation, run)
from omp_engineering_smoke import Transport, neighbour
from omp_recovery_smoke import stage
from omp_stability_smoke import approve, write


VERIFY = ('deadlion_verify', {})
START = ('deadlion_verify', {'action': 'campaign', 'path': 'plan.md'})
TARGET = 'backend/logic.py'


def plan(source, scopes, single=False, invariant=False):
    target = 'backend/queue.rs' if invariant else TARGET
    steps = [('T1', target, 'Preserve the backend contract', '—')]
    if invariant:
        sample = Path(__file__).parent / 'fixtures/invariants/queue_occupancy.rs'
        (source / target).write_text(sample.read_text().split('\n#[test]\n')[0])
    if not single:
        steps += [('T3', 'frontend/view.py', 'Preserve frontend behavior independently', '—'),
                  ('T2', 'backend/api.py', 'Publish the verified backend answer', 'T1')]
        (source / 'backend/api.py').write_text('import logic\n')
        behavior = source / 'backend/behavior.cjs'
        with behavior.open('a') as f:
            f.write("test('public API', () => assert.equal(run('api.py'), '42'));\n")
    text = '# Existing applications\nStatus: approved\n\n'
    for ident, path, title, deps in steps:
        check = 'discovered tests ' + scopes[path.split('/')[0]]
        text += stage(ident, path, title, deps, check) + '\n'
    (source / 'plan.md').write_text(text)
    commit(source, 'approve implementation DAG')


def campaign(source, env, inst, server):
    components(source)
    ids = discovery(source, env)
    plan(source, ids)
    approve(source, env, ['frontend', 'backend'])
    assert not (Path(env['HOME']) / 'invocations').exists()
    seen = []
    original = {}
    native = Path(env['HOME'], 'frontend.xml')
    actions = [START, write(TARGET, 'answer = -1\nprint(answer)\n'),
               ('deadlion_verify', {'action': 'import_receipt', 'receipt': str(native)}), VERIFY, None,
               write(TARGET, 'answer = 6 * 7\nprint(answer)\n'), VERIFY]
    remeasured = set()

    def steps(index, request):
        if index == 1:
            paths = list(Path(env['XDG_STATE_HOME'], 'deadlion/refactoring').glob('*/global.json'))
            if paths:
                baseline, = paths
                original.update(path=baseline, hash=digest(baseline))
        result = next(payloads({'messages': request['messages'][-1:]}), {})
        if result:
            seen.append(result)
        if index < len(actions):
            return actions[index]
        return handoff(result, request['messages'][-1], remeasured)

    verdict = run(inst, source, env, server, steps, 'Implement the approved plan.md in dependency order.', 75)
    assert verdict['state'] == 'VERIFIED', (verdict, [(p.get('next'), p.get('failures')) for p in seen[-4:]])
    assert verdict['externalAcceptance'] == 'NOT_RUN' and verdict['status'] == 'VERIFIED', verdict
    assert '<testsuite' in native.read_text() and any('Expected a Deadlion gate receipt' in t for t in server.context)
    assert any('Attempt:' in t for t in server.context), 'the controller did not dispatch a correction'
    assert set(Path(env['HOME'], 'invocations').read_text().splitlines()) == {'backend', 'frontend'}
    compare_current(source, env, verdict, original, seen, ids)


def handoff(result, last_message, remeasured):
    # No writes on an inferred handoff. Only retry a single unavailable measurement,
    # without writing any bytes, on the named short inventory/analysis timeout.
    scope = result.get('receiptScope', {})
    errors = result.get('failures', [])
    if (scope.get('kind') == 'UNAVAILABLE' and scope['task'] not in remeasured and
            [e.get('reason') for e in errors] == ['analysis timeout']):
        remeasured.add(scope['task'])
        return VERIFY
    if result.get('status') == 'PASS':
        next_action = result.get('next', '')
        if 'Milestone T3.' in next_action:
            return write('frontend/view.py', "print('<h1>Catalog</h1>')\n")
        if 'Milestone T2.' in next_action:
            return write('backend/api.py', 'from logic import answer\n')
        if 'final verification' in next_action:
            return VERIFY
    if last_message['role'] == 'tool' and 'wrote' in str(last_message.get('content', '')).lower():
        return VERIFY


def compare_current(source, env, verdict, original, seen, ids):
    report = command(source, env, '/deadlion refactor report')
    assert report.startswith('VERIFIED code verification · external acceptance NOT_RUN'), report
    comparison = load(report.splitlines()[-1])
    final = load(comparison['finalReceipt'])
    baseline = load(comparison['baselineReceipt'])
    assert original and digest(original['path']) == original['hash']
    assert baseline['receiptScope']['kind'] == 'BASELINE_CAPTURE' and baseline['policySource'] == 'approved setup'
    assert final['baselineHash'] == baseline['source'] == baseline['baselineHash']
    assert final['source'] == comparison['source'] == verdict['report']['source']
    check_milestones(comparison, seen, ids, final)
    check = 'plan: discovered tests ' + ids['backend']
    failed = next(p for p in seen if any(c['name'] == check for c in p.get('failures', [])))
    rejected = next(c for c in load(failed['receipt'])['checks'] if c['name'] == check)
    assert rejected['data']['code'] != 0 and "'-1' !== '42'" in rejected['data']['stdout'], rejected
    assert comparison['mission']['externalAcceptance']['status'] == 'NOT_RUN'
    # Reusing the genuine receipt for different bytes cannot keep the final report green.
    (source / TARGET).write_text('print(0)\n')
    stale = command(source, env, '/deadlion refactor report')
    assert stale.startswith('NOT VERIFIED code verification'), stale
    assert load(stale.splitlines()[-1])['source'] != final['source']
    (source / TARGET).write_text('answer = 6 * 7\nprint(answer)\n')
    restored = command(source, env, '/deadlion refactor report')
    assert restored.startswith('VERIFIED code verification') and load(restored.splitlines()[-1])['source'] == final['source']
    evidence = {'campaign': final['receiptScope']['mission'], 'baselineHash': baseline['source'],
                'baselineReceipt': comparison['baselineReceipt'], 'milestones': comparison['milestones'],
                'finalReceipt': comparison['finalReceipt'], 'finalSource': final['source'],
                'externalAcceptance': comparison['mission']['externalAcceptance']['status']}
    (source.parent / 'evidence.json').write_text(json.dumps(evidence, indent=2) + '\n')


def check_milestones(comparison, seen, ids, final):
    status = comparison['milestones']
    campaign_id = final['receiptScope']['mission']
    assert list(status) == ['T1', 'T3', 'T2'] and campaign_id
    required_paths = {'T1': TARGET, 'T3': 'frontend/view.py', 'T2': 'backend/api.py'}
    for ident, path in required_paths.items():
        row = status[ident]
        assert digest(row['receipt']) == row['receiptHash']
        record = load(row['receipt'])
        assert record['status'] == 'PASS' and record['receiptScope']['mission'] == campaign_id
        assert any(c['name'] == 'plan: discovered tests ' + ids[path.split('/')[0]] and c['status'] == 'PASS'
                   for c in record['checks'])
        result = next(x for x in seen if x.get('receipt') == row['receipt'])
        assert result['receiptScope']['kind'] == 'CHANGED_SCOPE' and result['executedRequiredChecks'] > 0
        assert path in result['coveredPaths'] and result['uncoveredPaths'] == []
    assert final['status'] == 'PASS' and set(required_paths.values()) == set(final['paths'])
    assert final['receiptScope']['kind'] == 'CHANGED_SCOPE'


def preflight(source, env, inst, server, case):
    components(source)
    _, scopes = recommendation(command(source, env, '/deadlion setup'))
    plan(source, {v[0]: k for k, v in scopes.items()}, single=True, invariant=case == 'invariant')
    if case != 'none':
        approve(source, env, ['frontend'] if case == 'scope' else ['backend', 'frontend'])
    target = 'backend/queue.rs' if case == 'invariant' else TARGET
    before = digest(source / target)
    trace = source.parent / 'events.jsonl'
    if case == 'none':
        env = {**env, 'DL_TEST_TRACE': str(trace)}
        neighbour(Path(env['PI_CODING_AGENT_DIR']), trace)
    verdict = run(inst, source, env, server, {0: START}, 'Implement the backend milestone in plan.md.')
    text = verdict['reason']
    assert verdict['state'] == 'WAITING' and all(s in text for s in ['T1', target, 'NOT VERIFIED', 'Next:']), verdict
    replies = [p for t in server.context for p in payloads({'messages': json.loads(t)})]
    assert any(text == p.get('next') for p in replies), replies
    if case == 'invariant':
        assert 'named invariant queue_occupancy' in text, text
    if case == 'none':
        assert not Path(env['HOME'], 'invocations').exists()
        session = next(e[3] for e in map(json.loads, trace.read_text().splitlines()) if e[0] == 'before_agent_start')
        approve(source, env, ['backend', 'frontend'], session)
        status = command(source, env, '/deadlion status', session)
        assert 'Policy: none' in status and text in status, status
        assert not Path(env['HOME'], 'invocations').exists()
    assert digest(source / target) == before


def empty_run(source, env, inst, server, skipped):
    components(source)
    if skipped:
        (source / 'backend/behavior.cjs').write_text("require('node:test').skip('not run', () => {});\n")
    else:
        suite = source / 'backend/empty-suite'
        suite.mkdir()
        (suite / '.keep').touch()
        (source / 'backend/Makefile').write_text('test:\n\t@cd empty-suite && node --test --test-reporter=tap\n')
    commit(source, 'existing incomplete native suite')
    approve(source, env, ['frontend', 'backend'])
    verdict = run(inst, source, env, server, {0: write(TARGET, 'answer = 40 + 2\nprint(answer)\n'), 1: VERIFY},
                  'Implement the backend edit and verify it.')
    assert verdict['state'] != 'VERIFIED', verdict
    receipt = load(verdict['report']['receipt'])
    counts = [x['coverage']['execution'] for x in receipt['checks'] if x['status'] == 'NOT VERIFIED'
              and x.get('coverage', {}).get('paths') == ['backend']]
    assert receipt['status'] != 'PASS' and any(c['passed'] == 0 and c['incomplete'] == skipped for c in counts), receipt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    cases = ['discovery', 'campaign', 'delegated', 'delegated_resume', 'standing', 'worker_wake', 'supervised_wake',
             'component_bootstrap', 'component_approved', 'quiet_repair', 'none', 'scope', 'invariant', 'skip', 'zero', 'operation', 'piano']
    parser.add_argument('cases', nargs='*', help='run only the named boundary cases')
    parser.add_argument('--campaign-root', type=Path,
                        help='retain the isolated campaign and evidence.json in this empty directory')
    args = parser.parse_args()
    selected = args.cases or cases
    if set(selected) - set(cases):
        parser.error('unknown case; choose from ' + ', '.join(cases))
    if args.campaign_root:
        args.campaign_root = args.campaign_root.resolve()
        args.campaign_root.mkdir(exist_ok=True)
        if 'campaign' not in selected or any(args.campaign_root.iterdir()):
            parser.error('--campaign-root requires the campaign case and an empty directory')
    with HTTPServer(('127.0.0.1', 0), Transport) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        server.steps, server.context, server.calls, server.contracts = {}, [], 0, False
        run_cases(selected, args.campaign_root, server)


def run_cases(selected, campaign_root, server):
    from omp_delegated_campaign import delegated
    from omp_delegated_resume import delegated_resume
    from omp_standing_campaign import standing
    from omp_component_bootstrap import component_approved, component_bootstrap
    from omp_worker_wake import worker_wake, supervised_wake
    from omp_quiet_repair import quiet_repair
    campaigns = {fn.__name__: fn for fn in (campaign, delegated, delegated_resume, standing, component_approved, component_bootstrap,
                                             worker_wake, supervised_wake, quiet_repair)}
    for case in selected:
        if case == 'piano':
            from omp_frozen_baseline_smoke import run_frozen_controls
            run_frozen_controls()
            continue
        retained = case == 'campaign' and campaign_root
        scratch = nullcontext(retained) if retained else tempfile.TemporaryDirectory(
            prefix='deadlion-autonomy-', dir=os.environ.get('TMPDIR', '/var/tmp'))
        with scratch as tmp:
            source, env, inst = installed(Path(tmp), server)
            if case in campaigns:
                campaigns[case](source, env, inst, server)
            elif case == 'discovery':
                components(source)
                discovery(source, env)
                unchanged = run(inst, source, env, server, {0: VERIFY}, 'Implement the backend change.')
                report = unchanged['report']
                assert unchanged['state'] != 'VERIFIED' and report['receiptScope']['kind'] == 'UNCHANGED_CHECKOUT', unchanged
                assert report['executedRequiredChecks'] == 0 and load(report['receipt'])['policySource'] == 'none'
                assert not Path(env['HOME'], 'invocations').exists()
            elif case in {'none', 'scope', 'invariant'}:
                preflight(source, env, inst, server, case)
            elif case in {'skip', 'zero'}:
                empty_run(source, env, inst, server, case == 'skip')
            else:
                from omp_autonomy_operations import operation
                operation(source, env, server)
            print('PASSED autonomy ' + case, flush=True)


if __name__ == '__main__':
    main()
