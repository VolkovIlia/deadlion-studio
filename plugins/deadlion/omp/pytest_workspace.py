"""Build the read-only project input for an offline pytest capsule (never copy the host checkout wholesale)."""
import hashlib
import json
import os
from pathlib import Path
import stat
import sys

MAX_BYTES = 256 << 20
MAX_FILES = 32768
PRIVATE = {'.git', '.ssh', '.aws', '.gnupg', '.npmrc', '.pypirc', '.netrc', '.kube', '.omp', '__pycache__'}


def allowed(parts):
    return not any(p.lower() in PRIVATE or p.lower().startswith('.env') or
                   p.lower().endswith(('.pem', '.key', '.p12', '.pfx', '.kdbx')) for p in parts)


def copy_file(source, dest, identity, remaining):
    fd = os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as src:
        meta = os.fstat(fd)
        if not stat.S_ISREG(meta.st_mode) or meta.st_mode != identity[0] or meta.st_size > remaining:
            raise ValueError(f'unstable or oversized capsule input: {dest.name}')
        digest = hashlib.sha256()
        size = 0
        with dest.open('xb') as out:
            while block := src.read(1 << 17):
                size += len(block)
                if size > meta.st_size:
                    raise ValueError('capsule input grew during capture')
                digest.update(block)
                out.write(block)
        if size != meta.st_size or digest.hexdigest() != identity[1]:
            raise ValueError(f'capsule input differs from verified bytes: {dest.name}')
        dest.chmod(0o700 if meta.st_mode & 0o111 else 0o600)
        return size


def stage(root, spec, work, require_all=False):
    files, scoped = json.loads(Path(spec).read_bytes())
    scoped = set(scoped)
    remaining = MAX_BYTES
    count = 0
    last_parent = None
    for name, (index, identity) in files.items():
        path = Path(name)
        if path.is_absolute() or str(path) != name or '..' in path.parts:
            raise ValueError('invalid capsule path')
        if not identity or not isinstance(identity[0], int) or not allowed(path.parts):
            if require_all:
                raise ValueError(f'ineligible required verification input: {name}')
            continue
        if not index and name not in scoped:
            continue
        count += 1
        if count > MAX_FILES:
            raise ValueError('capsule file count exceeds verification limit')
        parent = root / path.parent
        if parent != last_parent:
            if parent.resolve(strict=True) != parent:
                raise ValueError('capsule input directory changed')
            (work / path.parent).mkdir(exist_ok=True, parents=True)
            last_parent = parent
        remaining -= copy_file(root / path, work / path, identity, remaining)


if __name__ == '__main__':
    stage(Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3]), sys.argv[4:] == ['--all-inputs'])
