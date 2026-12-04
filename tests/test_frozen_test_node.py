import hashlib
import subprocess
import sys
from pathlib import Path

import pytest


PARSER = Path(__file__).resolve().parents[1] / 'plugins/deadlion/omp/frozen-test-node.py'


@pytest.mark.parametrize(('source', 'recognized'), [
    ('raise AssertionError("must not execute source")\ndef test_dto(): pass\n', True),
    ('"""\ndef test_dto(): pass\n"""\n', False),
    ('def test_dto(): pass\ndef test_dto(): pass\n', False),
    ('@pytest.mark.parametrize("x", [1, 2])\ndef test_dto(x): pass\n', False),
    ('def test_other(): pass\n', False),
])
def test_original_definition(tmp_path, source, recognized):
    path = tmp_path / 'test_contract.py'
    path.write_text(source)
    pin = hashlib.sha256(path.read_bytes()).hexdigest()
    command = [sys.executable, '-I', '-S', str(PARSER), str(path), pin, 'test_dto']
    assert subprocess.run(command, check=False).returncode == (0 if recognized else 1)
    path.write_text('def test_dto(): assert 1\n')
    assert subprocess.run(command, check=False).returncode == 1
