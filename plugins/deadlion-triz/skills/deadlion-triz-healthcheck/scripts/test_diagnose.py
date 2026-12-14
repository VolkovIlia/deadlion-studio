"""Regression tests for the evidence classifier; simulated observations only."""
import json
from copy import deepcopy
import unittest
from diagnose import classify, CONTRACT

C = json.loads(CONTRACT.read_text())

def observation(name, **extra):
    return {'origin': 'installed_reader', 'uri': 'skill://test-plugin/' + name + '/SKILL.md',
            'reader_api': 'skills.read', 'reader_context': 'test-session', 'surface': 'cloud',
            'locator_origin': 'advertised', 'request_valid': True, 'call_completed': True,
            'error_stage': None, 'read': 'PASS', **extra}


def resource_error(obs):
    obs.update(read='FAIL', error_stage='read', error='The tool failed internally.')


def executor_read(obs, name):
    obs.update(reader_api='executor.installed_file', reader_context='test-environment',
               surface='executor', locator_origin='verified_installation',
               uri='/verified/test-installation/' + name + '/SKILL.md')
    return obs


def healthy():
    return {'published_version': C['expected_version'], 'release_id': 'test-release',
            'discovered_skills': list(C['skill_roots'].values()),
            'discovery_complete': True, 'discovery_scope': 'automatic',
            'source_files': C['required_source_files'], 'source_complete': True,
            'runtime': {k: observation(k, **({'marker': spec['marker']} if 'marker' in spec
                                            else {'source_content_match': True}))
                        for k, spec in C['runtime_checks'].items()},
            'control': observation('control', different_plugin=True),
            'behavior': 'PASS', 'behavior_skill': 'core', 'math': 'PASS'}


class _DiagnosisAssertions(unittest.TestCase):
    def check(self, o, overall, code=None):
        r = classify(o, C)
        self.assertEqual(r['overall'], overall)
        if code: self.assertIn(code, [x['code'] for x in r['faults']])
        return r


class DiagnosisTests(_DiagnosisAssertions):
    def test_all_pass(self): self.assertEqual(self.check(healthy(), 'PASS')['core_ready'], 'PASS')
    def test_plugin_failure(self):
        o = healthy()
        for obs in o['runtime'].values(): resource_error(obs)
        r = self.check(o, 'FAIL', 'PLUGIN_RUNTIME_READ_FAILURE')
        self.assertEqual(r['checks']['behavior']['status'], 'NOT_TESTED')
        self.assertEqual(r['checks']['math']['status'], 'PASS')
        self.assertEqual(r['core_ready'], 'FAIL')
    def test_global_failure(self):
        o = healthy()
        for obs in o['runtime'].values(): resource_error(obs)
        resource_error(o['control'])
        self.check(o, 'FAIL', 'READER_GLOBAL_FAILURE')
    def test_partial(self):
        o = healthy(); resource_error(o['runtime']['health'])
        self.assertEqual(self.check(o, 'FAIL', 'PARTIAL_SKILL_READ_FAILURE')['core_ready'], 'PASS')
    def test_reference(self):
        o = healthy(); resource_error(o['runtime']['probe_ref'])
        self.assertEqual(self.check(o, 'FAIL', 'REFERENCE_READ_FAILURE')['core_ready'], 'PASS')
    def test_wrong_marker(self):
        o = healthy(); o['runtime']['probe']['marker'] = 'old'
        self.check(o, 'FAIL', 'RUNTIME_IDENTITY_MISMATCH')
    def test_wrong_core_marker(self):
        o = healthy(); o['runtime']['core']['marker'] = 'old'
        self.assertEqual(self.check(o, 'FAIL', 'RUNTIME_IDENTITY_MISMATCH')['core_ready'], 'FAIL')
    def test_wrong_version(self):
        o = healthy(); o['published_version'] = '4.1.8'
        self.check(o, 'FAIL', 'RELEASE_MISMATCH')
    def test_source_is_not_runtime(self):
        o = healthy(); o['runtime']['health']['origin'] = 'source'
        self.check(o, 'NOT_TESTED', 'INSUFFICIENT_EVIDENCE')
    def test_missing_source(self):
        o = healthy(); o['source_files'] = []
        self.check(o, 'FAIL', 'PACKAGE_INCOMPLETE')
    def test_discovery(self):
        o = healthy(); o['discovered_skills'] = []
        self.check(o, 'FAIL', 'DISCOVERY_MISSING')
    def test_behavior(self):
        o = healthy(); o['behavior'] = 'FAIL'
        self.assertEqual(self.check(o, 'FAIL', 'SOLVER_BEHAVIOR_FAILURE')['core_ready'], 'FAIL')
    def test_math(self):
        o = healthy(); o['math'] = 'FAIL'
        self.check(o, 'FAIL', 'MATH_FIXTURE_FAILURE')
    def test_empty_observations(self): self.check({}, 'NOT_TESTED', 'SOURCE_UNAVAILABLE')
    def test_unproven_identity(self):
        o = healthy(); del o['runtime']['probe']['marker']
        self.check(o, 'NOT_TESTED', 'INSUFFICIENT_EVIDENCE')
    def test_control_only(self):
        o = healthy(); resource_error(o['control'])
        self.check(o, 'FAIL', 'CONTROL_READ_FAILURE')
    def test_missing_control(self):
        o = healthy(); o.pop('control')
        self.check(o, 'NOT_TESTED', 'INSUFFICIENT_EVIDENCE')
    def test_wrong_behavior_origin(self):
        o = healthy(); o['runtime']['core']['origin'] = 'source'
        r = self.check(o, 'NOT_TESTED', 'INSUFFICIENT_EVIDENCE')
        self.assertEqual(r['core_ready'], 'NOT_TESTED')
        self.assertEqual(r['checks']['behavior']['status'], 'NOT_TESTED')
    def test_missing_behavior_skill(self):
        o = healthy(); del o['behavior_skill']
        self.assertEqual(self.check(o, 'NOT_TESTED')['core_ready'], 'NOT_TESTED')
    def test_legacy_behavior_not_core_pass(self):
        o = healthy(); o['behavior_skill'] = 'legacy'
        self.assertEqual(self.check(o, 'NOT_TESTED')['core_ready'], 'NOT_TESTED')
    def test_core_fails_legacy_passes(self):
        o = healthy(); resource_error(o['runtime']['core']); o['behavior_skill'] = 'legacy'
        r = self.check(o, 'FAIL', 'PARTIAL_SKILL_READ_FAILURE')
        self.assertEqual(r['checks']['behavior']['status'], 'PASS')
        self.assertEqual(r['core_ready'], 'FAIL')
    def test_new_core_not_discovered(self):
        o = healthy(); o['discovered_skills'].remove(C['skill_roots']['core']); o['runtime'].pop('core')
        self.assertEqual(self.check(o, 'FAIL', 'DISCOVERY_MISSING')['core_ready'], 'NOT_TESTED')



class ProvenanceTests(_DiagnosisAssertions):
    def no_fault(self, result, *codes):
        actual = {f['code'] for f in result['faults']}
        self.assertFalse(actual.intersection(codes), actual)

    def test_invalid_invocation_never_implies_plugin_failure(self):
        o = healthy()
        for obs in o['runtime'].values():
            resource_error(obs)
            obs.update(request_valid=False, error_stage='invocation',
                       error='TypeError: missing required argument package')
        r = self.check(o, 'NOT_TESTED', 'INVALID_READER_INVOCATION')
        self.assertEqual(r['core_ready'], 'NOT_TESTED')
        self.no_fault(r, 'PLUGIN_RUNTIME_READ_FAILURE', 'PARTIAL_SKILL_READ_FAILURE',
                      'ENTRYPOINT_RUNTIME_READ_FAILURE', 'READER_GLOBAL_FAILURE')

    def test_unverified_locator_does_not_prove_failure(self):
        o = healthy()
        resource_error(o['runtime']['core'])
        o['runtime']['core']['locator_origin'] = 'guessed'
        self.check(o, 'NOT_TESTED', 'UNVERIFIED_RUNTIME_LOCATOR')

    def test_wrong_uri_scheme_is_not_a_runtime_error(self):
        o = healthy()
        o['runtime']['core']['uri'] = 'skills://plugins/deadlion-triz/core'
        self.check(o, 'NOT_TESTED', 'UNVERIFIED_RUNTIME_LOCATOR')

    def test_unexecuted_or_transport_error_is_not_a_runtime_failure(self):
        for stage, code in [('aborted', 'READER_CALL_INCOMPLETE'),
                            ('transport', 'READER_TRANSPORT_FAILURE'),
                            (None, 'UNCLASSIFIED_READER_ERROR')]:
            with self.subTest(stage=stage):
                o = healthy()
                resource_error(o['runtime']['core'])
                o['runtime']['core']['error_stage'] = stage
                if stage == 'aborted':
                    o['runtime']['core']['call_completed'] = False
                r = self.check(o, 'NOT_TESTED', code)
                self.assertEqual(r['core_ready'], 'NOT_TESTED')

    def test_reader_context_required(self):
        for field in ('reader_context', 'surface'):
            with self.subTest(field=field):
                o = healthy()
                o['runtime']['core'].pop(field)
                self.check(o, 'NOT_TESTED', 'READER_CONTEXT_UNKNOWN')

    def test_source_api_cannot_be_relabelled_as_installed_reader(self):
        o = healthy()
        o['runtime']['core']['reader_api'] = 'plugin_creator.get_plugin_files'
        self.check(o, 'NOT_TESTED', 'UNSUPPORTED_READER_API')

    def test_old_observation_without_provenance_is_not_proof(self):
        o = healthy()
        o['runtime']['core'] = {'origin': 'installed_reader', 'uri': 'test:core',
                                'read': 'FAIL', 'error': 'The tool failed internally.'}
        r = self.check(o, 'NOT_TESTED', 'UNSUPPORTED_READER_API')
        self.assertEqual(r['core_ready'], 'NOT_TESTED')

    def test_pass_with_error_evidence_is_not_runtime_proof(self):
        for stage, error in [('read', None), (None, 'The tool failed internally.'),
                             ('read', 'The tool failed internally.')]:
            with self.subTest(stage=stage, error=error):
                o = healthy()
                o['runtime']['core'].update(error_stage=stage, error=error)
                r = self.check(o, 'NOT_TESTED', 'UNCLASSIFIED_READER_ERROR')
                self.assertEqual(r['core_ready'], 'NOT_TESTED')

    def test_nonstring_reader_metadata_is_not_a_classifier_crash(self):
        for field, code in [('reader_api', 'UNSUPPORTED_READER_API'),
                             ('error_stage', 'UNCLASSIFIED_READER_ERROR')]:
            for value in ([], {}, 7):
                with self.subTest(field=field, value=value):
                    o = healthy()
                    o['runtime']['core'][field] = value
                    self.check(o, 'NOT_TESTED', code)

    def test_later_valid_read_resolves_old_invocation_error(self):
        o = healthy()
        valid = deepcopy(o['runtime']['core'])
        invalid = deepcopy(valid)
        invalid.update(read='FAIL', request_valid=False, error_stage='invocation',
                       error='missing package')
        o['runtime']['core'] = {'attempts': [invalid, valid]}
        r = self.check(o, 'PASS')
        self.assertEqual(r['checks']['core']['selected_attempt'], 1)
        self.assertEqual(r['checks']['core']['attempts'][0]['error'], 'missing package')
        self.no_fault(r, 'INVALID_READER_INVOCATION')

    def test_later_genuine_failure_is_not_hidden_by_earlier_success(self):
        o = healthy()
        good = deepcopy(o['runtime']['core'])
        bad = deepcopy(good)
        resource_error(bad)
        o['runtime']['core'] = {'attempts': [good, bad]}
        self.assertEqual(self.check(o, 'FAIL')['core_ready'], 'FAIL')

    def test_later_wrong_identity_is_not_hidden_by_earlier_success(self):
        o = healthy()
        good = deepcopy(o['runtime']['core'])
        bad = deepcopy(good)
        bad['marker'] = 'old-release'
        o['runtime']['core'] = {'attempts': [good, bad]}
        self.check(o, 'FAIL', 'RUNTIME_IDENTITY_MISMATCH')

    def test_fallback_to_another_surface_does_not_prove_cloud_recovery(self):
        o = healthy()
        cloud = deepcopy(o['runtime']['core'])
        resource_error(cloud)
        executor = executor_read(deepcopy(o['runtime']['core']), 'core')
        o['runtime']['core'] = {'attempts': [cloud, executor]}
        r = self.check(o, 'NOT_TESTED', 'MIXED_READER_CONTEXTS')
        self.assertEqual(r['core_ready'], 'NOT_TESTED')

    def test_automatic_catalogue_requires_only_the_core(self):
        o = healthy()
        o['discovered_skills'] = ['deadlion-triz-core']
        self.check(o, 'PASS')

    def test_incomplete_catalogue_cannot_prove_missing_skills(self):
        o = healthy()
        o.update(discovered_skills=[], discovery_complete=False)
        r = self.check(o, 'NOT_TESTED', 'INCOMPLETE_DISCOVERY')
        self.no_fault(r, 'DISCOVERY_MISSING')
        self.assertEqual(r['core_ready'], 'PASS')

    def test_all_scope_still_requires_all_resolved_roots(self):
        o = healthy()
        o.update(discovery_scope='all', discovered_skills=['deadlion-triz-core'])
        self.assertEqual(self.check(o, 'FAIL', 'DISCOVERY_MISSING')['core_ready'], 'PASS')

    def test_incomplete_source_inventory_is_not_a_complete_package(self):
        o = healthy()
        o['source_complete'] = False
        self.check(o, 'NOT_TESTED', 'SOURCE_UNAVAILABLE')

    def test_unobserved_optional_reference_prevents_package_pass(self):
        o = healthy()
        o['runtime'].pop('ariz')
        r = self.check(o, 'NOT_TESTED', 'INSUFFICIENT_EVIDENCE')
        self.assertEqual(r['core_ready'], 'PASS')

    def test_control_in_another_context_cannot_localize_plugin_failure(self):
        o = healthy()
        for obs in o['runtime'].values():
            resource_error(obs)
        o['control']['reader_context'] = 'different-session'
        r = self.check(o, 'FAIL', 'CONTROL_CONTEXT_MISMATCH')
        self.no_fault(r, 'PLUGIN_RUNTIME_READ_FAILURE', 'READER_GLOBAL_FAILURE',
                      'PARTIAL_SKILL_READ_FAILURE')
        self.assertEqual(r['checks']['control']['status'], 'NOT_TESTED')

    def test_control_on_another_surface_cannot_prove_global_failure(self):
        o = healthy()
        for obs in o['runtime'].values():
            resource_error(obs)
        executor_read(o['control'], 'control')
        resource_error(o['control'])
        r = self.check(o, 'FAIL', 'CONTROL_CONTEXT_MISMATCH')
        self.no_fault(r, 'PLUGIN_RUNTIME_READ_FAILURE', 'READER_GLOBAL_FAILURE')

    def test_independent_control_required(self):
        o = healthy()
        o['control']['different_plugin'] = False
        self.check(o, 'NOT_TESTED', 'CONTROL_CONTEXT_MISMATCH')

    def test_mixed_successes_require_controls_for_both_surfaces(self):
        o = healthy()
        executor_read(o['runtime']['legacy'], 'legacy')
        o['controls'] = [o.pop('control'), executor_read(observation('control', different_plugin=True), 'control')]
        self.check(o, 'PASS')
        o['controls'].pop()
        self.check(o, 'NOT_TESTED', 'CONTROL_CONTEXT_MISMATCH')

    def test_mixed_surfaces_do_not_create_partial_cloud_failure(self):
        o = healthy()
        resource_error(o['runtime']['core'])
        for name, obs in o['runtime'].items():
            if name != 'core':
                executor_read(obs, name)
        o['controls'] = [o.pop('control'), executor_read(observation('control', different_plugin=True), 'control')]
        r = self.check(o, 'FAIL', 'ENTRYPOINT_RUNTIME_READ_FAILURE')
        self.no_fault(r, 'PARTIAL_SKILL_READ_FAILURE', 'PLUGIN_RUNTIME_READ_FAILURE')

    def test_failures_on_different_surfaces_do_not_form_one_plugin_failure(self):
        o = healthy()
        for name, obs in o['runtime'].items():
            if name != 'core':
                executor_read(obs, name)
            resource_error(obs)
        o['controls'] = [o.pop('control'), executor_read(observation('control', different_plugin=True), 'control')]
        r = self.check(o, 'FAIL', 'ENTRYPOINT_RUNTIME_READ_FAILURE')
        self.no_fault(r, 'PLUGIN_RUNTIME_READ_FAILURE', 'PARTIAL_SKILL_READ_FAILURE')

    def test_reference_failure_is_scoped_to_its_reader(self):
        o = healthy()
        executor_read(o['runtime']['probe_ref'], 'probe_ref')
        resource_error(o['runtime']['probe_ref'])
        o['controls'] = [o.pop('control'), executor_read(observation('control', different_plugin=True), 'control')]
        r = self.check(o, 'FAIL', 'SCOPED_RUNTIME_READ_FAILURE')
        self.no_fault(r, 'REFERENCE_READ_FAILURE')

    def test_verified_cloud_installation_is_valid_provenance(self):
        o = healthy()
        for obs in o['runtime'].values():
            obs['locator_origin'] = 'verified_installation'
        self.check(o, 'PASS')

    def test_legacy_reader_contract_is_supported_independently(self):
        o = healthy()
        for name, obs in {**o['runtime'], 'control': o['control']}.items():
            obs.update(reader_api='api_tool.read_resource', uri='skills://plugins/test/' + name)
        self.check(o, 'PASS')

    def test_verified_executor_reads_are_supported_independently(self):
        o = healthy()
        for name, obs in {**o['runtime'], 'control': o['control']}.items():
            executor_read(obs, name)
        self.check(o, 'PASS')


class OmpReaderTests(_DiagnosisAssertions):
    def native_observations(self):
        observations = healthy()
        for key, obs in {**observations['runtime'], 'control': observations['control']}.items():
            spec = C['runtime_checks'].get(key, {'skill': 'independent-control'})
            suffix = '/' + spec['relative_path'] if 'relative_path' in spec else ''
            obs.update(reader_api='omp.read', reader_context='omp:test-profile:test-project',
                       surface='executor', uri='skill://' + spec['skill'] + suffix + ':raw')
        return observations

    def test_native_skill_and_reference_reads_are_supported(self):
        result = self.check(self.native_observations(), 'PASS')
        self.assertEqual(result['core_ready'], 'PASS')

    def test_native_reference_failure_is_not_hidden_by_core_success(self):
        observations = self.native_observations()
        resource_error(observations['runtime']['probe_ref'])
        result = self.check(observations, 'FAIL', 'REFERENCE_READ_FAILURE')
        self.assertEqual(result['core_ready'], 'PASS')

    def test_filesystem_control_cannot_validate_native_reader(self):
        observations = self.native_observations()
        executor_read(observations['control'], 'control')
        result = self.check(observations, 'NOT_TESTED', 'CONTROL_CONTEXT_MISMATCH')
        self.assertEqual(result['checks']['control']['status'], 'NOT_TESTED')

    def test_another_omp_profile_is_not_a_matching_control(self):
        observations = self.native_observations()
        observations['control']['reader_context'] = 'omp:another-profile:another-project'
        self.check(observations, 'NOT_TESTED', 'CONTROL_CONTEXT_MISMATCH')

    def test_native_reader_cannot_be_claimed_on_cloud_surface(self):
        observations = self.native_observations()
        observations['runtime']['core']['surface'] = 'cloud'
        result = self.check(observations, 'NOT_TESTED', 'UNVERIFIED_RUNTIME_LOCATOR')
        self.assertEqual(result['core_ready'], 'NOT_TESTED')

    def test_native_reader_requires_discovered_skill_uri(self):
        observations = self.native_observations()
        observations['runtime']['core']['uri'] = '/source/skills/core/SKILL.md'
        self.check(observations, 'NOT_TESTED', 'UNVERIFIED_RUNTIME_LOCATOR')

    def test_native_source_only_read_cannot_certify_runtime(self):
        observations = self.native_observations()
        observations['runtime']['core']['origin'] = 'source'
        result = self.check(observations, 'NOT_TESTED', 'UNVERIFIED_RUNTIME_ORIGIN')
        self.assertEqual(result['core_ready'], 'NOT_TESTED')


if __name__ == '__main__':
    unittest.main()
