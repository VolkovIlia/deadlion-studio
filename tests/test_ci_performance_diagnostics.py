import pytest

from ci_performance_diagnostics import python_batches


def sources(root, rows):
    paths = []
    for name, text in rows.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        paths.append(path)
    return paths


def test_batches_keep_cross_file_cycles_and_cover_independent_sources(tmp_path):
    paths = sources(tmp_path, {'app/a.py': 'from .b import g\ndef f(n): return g(n-1)+g(n-2)',
                               'unrelated.py': 'pass', 'app/b.py': 'from .a import f\ndef g(n): return f(n)',
                               'other.py': 'pass'})
    batches = python_batches(tmp_path, paths, limit=2)
    assert sorted(p for batch in batches for p in batch) == sorted(paths)
    assert all(len(batch) <= 2 for batch in batches)
    assert any(set(batch) == {paths[0], paths[2]} for batch in batches)


def test_oversized_connected_group_is_not_silently_split(tmp_path):
    paths = sources(tmp_path, {'a.py': 'import b', 'b.py': 'import c', 'c.py': 'import a'})
    with pytest.raises(ValueError, match='Connected Python context exceeds'):
        python_batches(tmp_path, paths, limit=2)
