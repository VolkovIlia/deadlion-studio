"""Private verifier scratch supervisor and conservative orphan reaper (Linux)."""
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import sys
import time

UID = os.getuid()
BOOT = Path("/proc/sys/kernel/random/boot_id").read_text().strip()


def process_info(pid):
    try:
        row = Path(f"/proc/{int(pid)}/stat").read_text()
        fields = row[row.rfind(")") + 2:].split()
        return {"pid": int(pid), "state": fields[0], "group": int(fields[2]),
                "session": int(fields[3]), "start": fields[19]}
    except (OSError, ValueError, IndexError):
        return None


def parent_alive(parent):
    info = process_info(parent["pid"])
    return bool(info and info["state"] not in ("Z", "X", "x")
                and info["start"] == parent["start"])


def identity(path):
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != UID or info.st_mode & 0o077:
        raise ValueError(f"unsafe scratch directory: {path}")
    if path.resolve() != path:
        raise ValueError(f"unsafe scratch path: {path}")
    return [str(info.st_dev), str(info.st_ino)]


def read_private(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd) as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != UID or info.st_mode & 0o077 or info.st_size > 65536:
            raise ValueError("unsafe scratch manifest")
        return json.load(stream)


def lease_for(directory):
    lease = read_private(directory / "lease.json")
    if lease.get("schema") != 2 or lease.get("name") != directory.name or lease.get("uid") != UID:
        raise ValueError("unrecognized scratch lease")
    if lease.get("root") != identity(directory.parent) or lease.get("directory") != identity(directory):
        raise ValueError("scratch identity changed")
    if not isinstance(lease.get("parent"), dict) or not re.fullmatch(r"[a-f0-9-]{36}", lease.get("token", "")):
        raise ValueError("malformed scratch lease")
    return lease


def lock_file(directory):
    fd = os.open(directory / "worker.lock", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != UID or info.st_mode & 0o077:
        os.close(fd)
        raise ValueError("unsafe worker lock")
    return fd


def check_lock_identity(directory, fd):
    # The directory may have been reaped while a would-be worker waited on the
    # old lock inode. In that case it must not start the evaluator.
    observed = (directory / "worker.lock").lstat()
    actual = os.fstat(fd)
    if (observed.st_dev, observed.st_ino) != (actual.st_dev, actual.st_ino):
        raise ValueError("scratch worker lock replaced")


def group_live(pid):
    if type(pid) is not int or pid <= 1:
        return True
    try:
        os.killpg(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    seen = False
    for entry in Path("/proc").iterdir():
        if not entry.name.isdecimal():
            continue
        info = process_info(entry.name)
        if info and info["group"] == pid:
            seen = True
            if info["state"] not in ("Z", "X", "x"):
                return True
    # Only visible zombie members do not use scratch. If ownership cannot be
    # observed, retain the directory rather than guessing.
    return not seen


def register(directory, lease):
    pid = os.getpid()
    info = process_info(pid)
    if not info or info["group"] != pid or info["session"] != pid:
        raise ValueError("scratch supervisor must own a detached process group")
    entry = directory / f"group-{pid}-{info['start']}.json"
    temporary = directory / (".register-" + str(pid) + "-" + info["start"])
    with temporary.open("x") as stream:
        json.dump({"pid": pid, "start": info["start"], "boot": BOOT, "token": lease["token"]}, stream)
        stream.flush()
        os.fsync(stream.fileno())
    temporary.replace(entry)
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def run(directory, token, argv):
    if not argv:
        raise ValueError("missing evaluator command")
    if not re.fullmatch(r"job-(?:[A-Za-z0-9]{6}|[a-f0-9-]{36})", directory.name):
        raise ValueError("unpublished scratch directory")
    original_umask = os.umask(0o077)
    fd = lock_file(directory)
    try:
        fcntl.flock(fd, fcntl.LOCK_SH)
        check_lock_identity(directory, fd)
        lease = lease_for(directory)
        if lease["token"] != token or lease["boot"] != BOOT or not parent_alive(lease["parent"]):
            raise ValueError("scratch owner disappeared before evaluator start")
        register(directory, lease)
        # Keep the caller's environment, cwd and stdio. The direct evaluator
        # and its ordinary descendants share this supervisor's process group.
        os.umask(original_umask)
        child = subprocess.Popen(argv)
        while True:
            if not parent_alive(lease["parent"]):
                os.killpg(os.getpgrp(), signal.SIGKILL)
            try:
                code = child.wait(timeout=0.15)
                return code if code >= 0 else 128 - code
            except subprocess.TimeoutExpired:
                continue
    finally:
        os.close(fd)


def reap(root, caller_pid, caller_start, own):
    identity(root)
    caller = {"pid": int(caller_pid), "start": caller_start}
    for directory in root.iterdir():
        if own and directory.name != own:
            continue
        staging = re.fullmatch(r"init-(\d+)-(\d+)-([a-f0-9-]{36})-([a-f0-9-]{36})", directory.name)
        if staging and not own:
            pid, start, boot, _ = staging.groups()
            try:
                identity(directory)
                if boot != BOOT or not parent_alive({"pid": int(pid), "start": start}):
                    # Only the pre-publication namespace is eligible. The
                    # supervisor never accepts an init-* directory.
                    shutil.rmtree(directory)
            except (OSError, ValueError):
                pass
            continue
        if not re.fullmatch(r"job-(?:[A-Za-z0-9]{6}|[a-f0-9-]{36})", directory.name):
            continue
        try:
            legacy = read_private(directory / "lease.json")
            if legacy.get("schema") == 1:
                if own or legacy.get("uid") != UID or legacy.get("name") != directory.name:
                    continue
                identity(directory)
                if legacy.get("boot") == BOOT:
                    parent = process_info(legacy.get("parent"))
                    if legacy.get("starting") or (parent and parent["state"] not in ("Z","X","x")) or any(
                            group_live(pid) for pid in legacy.get("groups", [])):
                        continue
                shutil.rmtree(directory)
                continue
            lease = lease_for(directory)
            if own:
                if lease["boot"] != BOOT or lease["parent"] != caller:
                    continue
            elif lease["boot"] == BOOT and parent_alive(lease["parent"]):
                continue
            fd = lock_file(directory)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                check_lock_identity(directory, fd)
                if lease_for(directory) != lease:
                    continue
                groups = []
                for entry in directory.glob("group-*.json"):
                    item = read_private(entry)
                    if item.get("token") != lease["token"] or item.get("boot") != lease["boot"]:
                        raise ValueError("foreign worker record")
                    if entry.name != f"group-{item['pid']}-{item['start']}.json":
                        raise ValueError("worker identity changed")
                    groups.append(item["pid"])
                if lease["boot"] == BOOT and any(group_live(pid) for pid in groups):
                    continue
                shutil.rmtree(directory)
            finally:
                os.close(fd)
        except (OSError, ValueError, KeyError, TypeError):
            # Unknown or legacy directories are never deleted speculatively.
            continue
    return 0


if __name__ == "__main__":
    try:
        command, *args = sys.argv[1:]
        if command == "run":
            sys.exit(run(Path(args[0]), args[1], args[2:]))
        if command == "reap" and len(args) == 4:
            sys.exit(reap(Path(args[0]), *args[1:]))
        raise ValueError("invalid scratch supervisor request")
    except (OSError, ValueError, KeyError, TypeError) as error:
        print(f"verifier scratch: {error}", file=sys.stderr)
        sys.exit(2)
