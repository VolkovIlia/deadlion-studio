"""A concurrent replacement must survive even at the final rename boundary."""
import ctypes
import hashlib
import os
from pathlib import Path
import runpy
from types import SimpleNamespace

import pytest


RESTORE = runpy.run_path(str(Path(__file__).parents[1] / 'plugins/deadlion/omp/restore_plan.py'))['restore']


@pytest.mark.parametrize('kind', ['file', 'symlink', 'directory'])
def test_concurrent_plan_replacement_is_retained(tmp_path, monkeypatch, kind):
    plan = tmp_path / 'plan.md'
    plan.write_bytes(b'archived note')
    observed = hashlib.sha256(plan.read_bytes()).hexdigest()
    mode = plan.stat().st_mode
    other = tmp_path / 'external-edit'
    if kind == 'file':
        other.write_bytes(b'an unarchived change')
    elif kind == 'symlink':
        other.symlink_to('protected-test.py')
    else:
        other.mkdir()
        (other / 'keep').write_bytes(b'unrelated')
    inode = other.lstat().st_ino
    real_rename = ctypes.CDLL(None, use_errno=True).renameat2

    def race(parent, left, parent2, right, flags):
        if other.exists() or other.is_symlink():
            plan.unlink()
            other.rename(plan)
        return real_rename(parent, left, parent2, right, flags)

    monkeypatch.setattr(ctypes, 'CDLL', lambda *_a, **_kw: SimpleNamespace(renameat2=race))
    parent = os.open(tmp_path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        with pytest.raises(ValueError, match='Concurrent plan edit'):
            RESTORE(parent, 'plan.md', b'original registered plan', observed, mode)
    finally:
        os.close(parent)
    assert plan.lstat().st_ino == inode
    assert not list(tmp_path.glob('.deadlion-plan-*'))
