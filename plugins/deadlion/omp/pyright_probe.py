"""Answer Pyright's two interpreter queries without running its -c in a project.

Invoked by the worker with the selected CPython, -I -S, a read-only venv and
no ambient environment. Never evaluate executable .pth lines or customizers.
"""
import json
import os
from pathlib import Path
import stat
import sys


def path_lines(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        meta = os.fstat(fd)
        if not stat.S_ISREG(meta.st_mode) or meta.st_size > 65536:
            raise ValueError('unsafe Python site path file')
        raw = stream.read(meta.st_size + 1)
        if len(raw) != meta.st_size:
            raise ValueError('Python site path file size changed')
    return raw.decode('utf-8').splitlines()


def search_paths(site):
    paths = [*sys.path, str(site)]
    for file in sorted(site.glob('*.pth')):
        for line in path_lines(file):
            if not line or line.startswith(('#', 'import ', 'import\t')):
                continue
            directory = (site / line.rstrip()).resolve()
            if not directory.is_relative_to(site):
                raise ValueError('external .pth search path not isolated')
            if directory.is_dir() and str(directory) not in paths:
                paths.append(str(directory))
    return paths


def main():
    args = sys.argv[1:]
    if len(args) == 3 and args[:2] == ['-I', '-c'] and 'tuple(sys.version_info)' in args[2]:
        result = tuple(sys.version_info)
    elif len(args) == 2 and args[0] == '-c' and 'path=orig_sys_path, prefix=sys.prefix' in args[1]:
        site = Path(os.environ['DL_PYRIGHT_SITE'])
        result = dict(path=search_paths(site), prefix=str(site.parents[2]))
    else:
        raise ValueError('unsupported Pyright interpreter query')
    json.dump(result, sys.stdout)


if __name__ == '__main__':
    main()
