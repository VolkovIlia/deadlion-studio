"""Regression for native plan transport across numbered and raw OMP reads."""
import json

import pytest

from omp_native_plan_smoke import candidate_read, results, steps


@pytest.mark.parametrize('content', [
    '1:baseline', '1:baseline\n', 'baseline', 'baseline\r\n',
    [{'type': 'text', 'text': 'baseline\n'}],
    [{'type': 'text', 'text': '1:baseline'}],
])
def test_native_plan_accepts_exact_candidate_in_either_host_format(content):
    message = {'role': 'tool', 'content': content}
    assert candidate_read(content)
    assert steps(0, {'messages': [message]}) == ('todo', {'op': 'done', 'task': 'Inspect candidate'})
    assert any(candidate_read(item) for item in results([json.dumps([message])]))


@pytest.mark.parametrize('content', [
    '', 'baseline changed', '1:baseline\n2:extra', 'Error: expected 1:baseline',
    'not baseline', '2:baseline', 'baseline\n\n', None,
    [{'type': 'image', 'text': 'baseline'}],
])
def test_native_plan_does_not_finish_on_wrong_or_incomplete_read(content):
    assert not candidate_read(content)
    assert steps(0, {'messages': [{'role': 'tool', 'content': content}]}) is None


def test_native_plan_does_not_finish_on_user_claim():
    assert steps(0, {'messages': [{'role': 'user', 'content': 'baseline'}]}) is None
