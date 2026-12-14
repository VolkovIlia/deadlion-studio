#!/usr/bin/env python3
"""Classify supplied evidence; no API calls, network, or hidden platform access."""
import argparse
import json
from pathlib import Path

PASS, FAIL, NT = 'PASS', 'FAIL', 'NOT_TESTED'
CONTRACT = Path(__file__).resolve().parent.parent / 'references' / 'diagnostic-contract.json'
READERS = {'skills.read': 'skill://', 'api_tool.read_resource': 'skills://',
           'omp.read': 'skill://', 'executor.installed_file': '/'}
INVALID_STAGES = {'invocation': 'INVALID_READER_INVOCATION',
                  'locator': 'UNVERIFIED_RUNTIME_LOCATOR',
                  'aborted': 'READER_CALL_INCOMPLETE',
                  'transport': 'READER_TRANSPORT_FAILURE'}
HINTS = {
    'INVALID_READER_INVOCATION': 'Use the current tool schema and retry the actual request.',
    'UNVERIFIED_RUNTIME_LOCATOR': 'Resolve the exact locator through current discovery or installations.',
    'UNVERIFIED_RUNTIME_ORIGIN': 'Read an installed resource; source and archive reads are not runtime evidence.',
    'UNSUPPORTED_READER_API': 'Use an available installed-skill reader, not a source-management API.',
    'READER_CONTEXT_UNKNOWN': 'Record the actual reader, host surface and session or environment ID.',
    'MIXED_READER_CONTEXTS': 'Keep attempts from different reader contexts in separate diagnostic runs.',
    'READER_CALL_INCOMPLETE': 'Obtain a completed tool result; an aborted request proves no read failure.',
    'READER_TRANSPORT_FAILURE': 'Restore the reader transport and retry; no resource read is established.',
    'UNCLASSIFIED_READER_ERROR': 'Record whether the valid request completed with a resource-read error.',
    'DISCOVERY_MISSING': 'Check the required entries in the declared complete discovery scope.',
    'INCOMPLETE_DISCOVERY': 'Finish pagination and record the discovery scope before judging absence.',
    'SOURCE_UNAVAILABLE': 'Obtain an independent complete source inventory.',
    'PACKAGE_INCOMPLETE': 'Restore the missing files in the owning source and republish.',
    'RELEASE_MISMATCH': 'Compare the current published version with the independent contract.',
    'RUNTIME_IDENTITY_MISMATCH': 'Compare runtime bytes or marker with current source; retest a fresh session.',
    'CONTROL_CONTEXT_MISMATCH': 'Read an independent plugin using the same reader, context and surface.',
    'CONTROL_READ_FAILURE': 'Retest an independent known-good plugin in this same reader context.',
    'READER_GLOBAL_FAILURE': 'Investigate the shared reader; this does not prove a service-wide outage.',
    'PLUGIN_RUNTIME_READ_FAILURE': 'Retest all roots in a fresh session and obtain host resource-resolution logs.',
    'ENTRYPOINT_RUNTIME_READ_FAILURE': 'Retest the primary entry point through its verified installed locator.',
    'SCOPED_RUNTIME_READ_FAILURE': 'Complete the other root checks in this reader context before generalizing.',
    'PARTIAL_SKILL_READ_FAILURE': 'Compare working and failing roots within this same reader context.',
    'REFERENCE_READ_FAILURE': 'Compare the exact reference path and case with source in the same reader context.',
    'SOLVER_BEHAVIOR_FAILURE': 'Inspect the actual solver output against the behavioral rubric.',
    'MATH_FIXTURE_FAILURE': 'Recalculate the independent fixture and its assumptions.',
    'INSUFFICIENT_EVIDENCE': 'Collect the missing genuine observations; do not infer a runtime failure.',
}


def _fault(faults, code, evidence):
    faults.append({'code': code, 'evidence': evidence, 'next_test': HINTS[code],
                   'confidence': 'observed_fault_class_not_exact_cause',
                   'possible_causes': []})


def _signature(obs):
    values = tuple(obs.get(k) for k in ('reader_api', 'reader_context', 'surface'))
    return values if all(isinstance(v, str) and v for v in values) else None


def _request_issue(obs):
    if not isinstance(obs, dict) or not obs:
        return 'INSUFFICIENT_EVIDENCE'
    if obs.get('origin') != 'installed_reader':
        return 'UNVERIFIED_RUNTIME_ORIGIN'
    api = obs.get('reader_api')
    if not isinstance(api, str) or api not in READERS:
        return 'UNSUPPORTED_READER_API'
    if obs.get('request_valid') is not True:
        return 'INVALID_READER_INVOCATION'
    uri = obs.get('uri')
    if (obs.get('locator_origin') not in ('advertised', 'verified_installation')
            or not isinstance(uri, str) or not uri.startswith(READERS[api])):
        return 'UNVERIFIED_RUNTIME_LOCATOR'
    if not _signature(obs) or obs.get('surface') not in ('cloud', 'executor'):
        return 'READER_CONTEXT_UNKNOWN'
    if api == 'executor.installed_file' and (obs['surface'] != 'executor'
                                             or obs['locator_origin'] != 'verified_installation'):
        return 'UNVERIFIED_RUNTIME_LOCATOR'
    if api == 'omp.read' and obs['surface'] != 'executor':
        return 'UNVERIFIED_RUNTIME_LOCATOR'
    if obs.get('call_completed') is not True:
        return 'READER_CALL_INCOMPLETE'
    stage = obs.get('error_stage')
    if stage is not None and not isinstance(stage, str):
        return 'UNCLASSIFIED_READER_ERROR'
    if stage in INVALID_STAGES:
        return INVALID_STAGES[stage]
    if obs.get('read') not in (PASS, FAIL):
        return 'INSUFFICIENT_EVIDENCE'
    if obs['read'] == FAIL and stage != 'read':
        return 'UNCLASSIFIED_READER_ERROR'
    if obs['read'] == PASS and (stage not in (None, '') or obs.get('error')):
        return 'UNCLASSIFIED_READER_ERROR'
    return None


def _select_attempt(record):
    attempts = record.get('attempts') or [record]
    if not isinstance(attempts, list):
        return {}, None, [], 'INSUFFICIENT_EVIDENCE'
    selected, issues, signatures = None, [], set()
    for index, obs in enumerate(attempts):
        issue = _request_issue(obs)
        if issue:
            issues.append({'attempt': index, 'code': issue})
        else:
            selected = (obs, index)
            signatures.add(_signature(obs))
    if len(signatures) > 1:
        return selected[0], None, issues, 'MIXED_READER_CONTEXTS'
    if selected:
        return selected[0], selected[1], issues, None
    last = attempts[-1] if attempts and isinstance(attempts[-1], dict) else {}
    return last, None, issues, issues[-1]['code'] if issues else 'INSUFFICIENT_EVIDENCE'


def _read_check(record, spec=None):
    record = record if isinstance(record, dict) else {}
    obs, index, issues, problem = _select_attempt(record)
    result, mismatch = NT, False
    if problem is None:
        result = obs['read']
        if result == PASS and spec:
            if 'marker' in spec:
                identity = obs.get('marker')
                result = NT if not isinstance(identity, str) else PASS if identity == spec['marker'] else FAIL
            else:
                identity = obs.get('source_content_match')
                result = NT if not isinstance(identity, bool) else PASS if identity else FAIL
            mismatch = result == FAIL
    check = {'status': result, 'observation': obs, 'request_ok': problem is None,
             'selected_attempt': index, 'request_issues': issues}
    if record.get('attempts'):
        check['attempts'] = record['attempts']
    check['fault'] = 'RUNTIME_IDENTITY_MISMATCH' if mismatch else problem
    return check


def _record_read_fault(faults, name, check):
    code = check['fault']
    if code and code != 'INSUFFICIENT_EVIDENCE':
        _fault(faults, code, {'check': name, 'observation': check['observation']})


def _version_check(o, c, faults):
    version, expected = o.get('published_version'), c['expected_version']
    result = NT if version is None else PASS if version == expected else FAIL
    if result == FAIL:
        _fault(faults, 'RELEASE_MISMATCH', {'expected': expected, 'published': version})
    return {'status': result, 'expected': expected, 'observed': version}


def _discovery_check(o, c, faults):
    scope, supplied = o.get('discovery_scope'), o.get('discovered_skills')
    scopes = c['discovery_scopes']
    complete = o.get('discovery_complete') is True
    if not complete or scope not in scopes or not isinstance(supplied, list):
        _fault(faults, 'INCOMPLETE_DISCOVERY', {'scope': scope, 'complete': complete})
        return {'status': NT, 'scope': scope, 'missing': None}
    missing = sorted(set(scopes[scope]) - set(supplied))
    if missing:
        _fault(faults, 'DISCOVERY_MISSING', {'scope': scope, 'missing': missing})
    return {'status': FAIL if missing else PASS, 'scope': scope, 'missing': missing}


def _source_check(o, c, faults):
    supplied = o.get('source_files')
    if o.get('source_complete') is not True or not isinstance(supplied, list):
        _fault(faults, 'SOURCE_UNAVAILABLE', 'Complete independent inventory not supplied.')
        return {'status': NT, 'missing': None}
    missing = sorted(set(c['required_source_files']) - set(supplied))
    if missing:
        _fault(faults, 'PACKAGE_INCOMPLETE', missing)
    return {'status': FAIL if missing else PASS, 'missing': missing}


def _aggregate(values):
    return FAIL if FAIL in values else PASS if values and all(v == PASS for v in values) else NT


def _controls(o, checks, faults):
    supplied = o.get('controls', [o.get('control') or {}])
    supplied = supplied if isinstance(supplied, list) else []
    mapped, observations = {}, []
    for record in supplied:
        check = _read_check(record)
        if check['observation'].get('different_plugin') is not True:
            check['status'] = NT
        observations.append(check)
        signature = _signature(check['observation'])
        if signature and check['request_ok'] and check['observation'].get('different_plugin') is True:
            mapped[signature] = check
    required = {_signature(ch['observation']) for ch in checks.values() if 'observation' in ch}
    required.discard(None)
    missing = sorted(signature for signature in required if signature not in mapped)
    if missing:
        _fault(faults, 'CONTROL_CONTEXT_MISMATCH', missing)
    values = [mapped[s]['status'] if s in mapped else NT for s in required]
    if not required:
        values = [ch['status'] for ch in observations]
    checks['control'] = {'status': _aggregate(values), 'observations': observations,
                         'unmatched_readers': missing}
    return mapped


def _root_faults(checks, c, controls, faults):
    groups = {}
    for name in c['skill_roots']:
        check = checks[name]
        if check['request_ok']:
            groups.setdefault(_signature(check['observation']), []).append(name)
    for signature, names in groups.items():
        failed = [n for n in names if checks[n]['observation'].get('read') == FAIL]
        passed = [n for n in names if checks[n]['status'] == PASS]
        control = controls.get(signature, {}).get('status', NT)
        evidence = {'reader': signature, 'failed_roots': failed, 'passed_roots': passed}
        if control == FAIL:
            _fault(faults, 'READER_GLOBAL_FAILURE' if failed else 'CONTROL_READ_FAILURE', evidence)
        elif failed and control == PASS:
            if passed:
                code = 'PARTIAL_SKILL_READ_FAILURE'
            elif set(failed) == set(c['skill_roots']) and checks['discovery']['status'] == checks['source']['status'] == PASS:
                code = 'PLUGIN_RUNTIME_READ_FAILURE'
            else:
                code = 'ENTRYPOINT_RUNTIME_READ_FAILURE' if 'core' in failed else 'SCOPED_RUNTIME_READ_FAILURE'
            _fault(faults, code, evidence)


def _reference_faults(checks, c, faults):
    for name, spec in c['runtime_checks'].items():
        parent = spec.get('parent')
        if not parent:
            continue
        child, root = checks[name], checks[parent]
        if (root['status'] == PASS and child['status'] == FAIL and child['request_ok']
                and child['observation'].get('read') == FAIL
                and _signature(root['observation']) == _signature(child['observation'])):
            _fault(faults, 'REFERENCE_READ_FAILURE', name)
        elif (child['status'] == FAIL and child['request_ok'] and child['observation'].get('read') == FAIL
              and (root['status'] == NT or _signature(root['observation']) != _signature(child['observation']))):
            _fault(faults, 'SCOPED_RUNTIME_READ_FAILURE', name)


def _behavior_and_math(checks, o, faults):
    tested = o.get('behavior_skill')
    behavior = o.get('behavior', NT) if tested in ('core', 'solver', 'legacy') and checks[tested]['status'] == PASS else NT
    behavior = behavior if behavior in (PASS, FAIL) else NT
    math = o.get('math', NT)
    math = math if math in (PASS, FAIL) else NT
    checks['behavior'] = {'status': behavior, 'tested_skill': tested if behavior != NT else None}
    checks['math'] = {'status': math}
    if behavior == FAIL:
        _fault(faults, 'SOLVER_BEHAVIOR_FAILURE', tested)
    if math == FAIL:
        _fault(faults, 'MATH_FIXTURE_FAILURE', 'Independent math fixture.')


def _core_ready(checks):
    core, behavior = checks['core']['status'], checks['behavior']
    if core == FAIL or (core == PASS and behavior['tested_skill'] == 'core' and behavior['status'] == FAIL):
        return FAIL
    return PASS if core == PASS and behavior['tested_skill'] == 'core' and behavior['status'] == PASS else NT


def classify(o, c):
    faults = []
    checks = {'version': _version_check(o, c, faults), 'discovery': _discovery_check(o, c, faults),
              'source': _source_check(o, c, faults)}
    actual = o.get('runtime') or {}
    for name, spec in c['runtime_checks'].items():
        checks[name] = _read_check(actual.get(name), spec)
        _record_read_fault(faults, name, checks[name])
    controls = _controls(o, checks, faults)
    _root_faults(checks, c, controls, faults)
    _reference_faults(checks, c, faults)
    _behavior_and_math(checks, o, faults)
    core_ready = _core_ready(checks)
    overall = _aggregate([ch['status'] for ch in checks.values()] + [core_ready])
    unknown = [name for name, ch in checks.items() if ch['status'] == NT]
    if unknown:
        _fault(faults, 'INSUFFICIENT_EVIDENCE', unknown)
    return {'protocol': c['protocol'], 'overall': overall, 'core_ready': core_ready,
            'published_version': o.get('published_version'), 'expected_version': c['expected_version'],
            'release_id': o.get('release_id'), 'checks': checks, 'faults': faults,
            'limitation': 'Classifies supplied provenance and observations only; cannot verify their truth or inspect hidden platform logs.'}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('observations', type=Path)
    parser.add_argument('--contract', type=Path, default=CONTRACT)
    args = parser.parse_args()
    result = classify(json.loads(args.observations.read_text()), json.loads(args.contract.read_text()))
    print(json.dumps(result, indent=2, ensure_ascii=False))
    return 0 if result['overall'] == PASS else 1 if result['overall'] == FAIL else 2


if __name__ == '__main__':
    raise SystemExit(main())
