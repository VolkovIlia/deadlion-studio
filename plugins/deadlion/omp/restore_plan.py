"""Replace an archived annotation without unlinking a concurrently replaced plan."""
import ctypes
import hashlib
import json
import os
from pathlib import Path
import stat
import sys
import tempfile


def matches(parent, name, expected, mode):
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=parent)
    except OSError:
        return False
    before = os.fstat(fd)
    if not stat.S_ISREG(before.st_mode) or before.st_mode != mode or before.st_nlink != 1:
        os.close(fd)
        return False
    with os.fdopen(fd, 'rb') as stream:
        fingerprint = hashlib.file_digest(stream, 'sha256').hexdigest()
        live = os.stat(name, dir_fd=parent, follow_symlinks=False)
        return (fingerprint == expected and before.st_ino == live.st_ino and
                before.st_ctime_ns == live.st_ctime_ns)


def exchange(parent, left, right):
    # Both original inodes survive even when an editor replaces the plan
    # between the last check and the rename. Fail closed on unsupported FSes.
    rename = ctypes.CDLL(None, use_errno=True).renameat2
    if rename(parent, os.fsencode(left), parent, os.fsencode(right), 2):  # RENAME_EXCHANGE
        raise OSError(ctypes.get_errno(), 'Cannot exchange plan with its registered revision')


def restore(parent, name, text, expected, mode):
    if not matches(parent, name, expected, mode):
        raise ValueError('Plan changed during annotation recovery')
    # Use the same directory descriptor for creation and exchange even if its path moves.
    with tempfile.NamedTemporaryFile(dir=f'/proc/self/fd/{parent}', prefix='.deadlion-plan-', delete=False) as out:
        temporary = Path(out.name).name
        out.write(text)
        out.flush()
        os.fchmod(out.fileno(), stat.S_IMODE(mode))
        os.fsync(out.fileno())
    ours = hashlib.sha256(text).hexdigest()
    remove = ours
    try:
        exchange(parent, name, temporary)
        remove = expected
        if not matches(parent, temporary, expected, mode):
            # Do not destroy either side of a second concurrent replacement.
            if matches(parent, name, ours, mode):
                exchange(parent, name, temporary)
                remove = ours
            raise ValueError('Concurrent plan edit; the unarchived inode was retained')
    finally:
        if matches(parent, temporary, remove, mode):
            os.unlink(temporary, dir_fd=parent)
        os.fsync(parent)


def main(path, revision, expected, target, mode):
    path = Path(path)
    text = json.loads(Path(revision).read_bytes())['text'].encode()
    if hashlib.sha256(text).hexdigest() != target or path.parent.resolve() != path.parent:
        raise ValueError('Registered plan or parent changed during recovery')
    parent = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        if os.path.realpath(f'/proc/self/fd/{parent}') != str(path.parent):
            raise ValueError('Unsafe plan parent')
        restore(parent, path.name, text, expected, int(mode))
    finally:
        os.close(parent)


if __name__ == '__main__':
    main(*sys.argv[1:])
