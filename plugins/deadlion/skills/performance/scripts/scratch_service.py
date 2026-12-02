"""Ownership bridge for native candidate services launched outside the scratch guard's process tree.

Only a private, versioned lease created by Deadlion can name these units. The
service itself checks the lease before opening any candidate files. The guard
can stop the exact unit after its evaluator is killed, without scanning other
user services.
"""
from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import threading
import time
import uuid

UUID = r"[a-f0-9-]{36}"
BOOT = Path("/proc/sys/kernel/random/boot_id").read_text().strip()


def process_alive(owner):
    try:
        if owner["boot"] != BOOT or type(owner["pid"]) is not int or owner["pid"] <= 1:
            return False
        row = Path(f"/proc/{owner['pid']}/stat").read_text()
        fields = row[row.rfind(")") + 2:].split()
        return fields[0] not in ("Z", "X", "x") and fields[19] == owner["start"]
    except (OSError, ValueError, KeyError, IndexError, TypeError):
        return False


def directory_identity(path):
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or path.resolve()!=path:
        raise ValueError("unsafe scratch service directory")
    return [str(info.st_dev), str(info.st_ino)]


def read_private(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd) as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or info.st_size>65536:
            raise ValueError("unsafe scratch service record")
        return json.load(stream)


def lease(directory, token):
    record=read_private(directory/"lease.json")
    if (record.get("schema")!=3 or record.get("token")!=token or
            not re.fullmatch(UUID,token) or directory.name!="job-"+token or
            record.get("boot")!=BOOT or record.get("uid")!=os.getuid() or
            record.get("directory")!=directory_identity(directory) or
            record.get("root")!=directory_identity(directory.parent)):
        raise ValueError("scratch service lease identity changed")
    return record


def service_name(token, identifier):
    if not re.fullmatch(UUID,token) or not re.fullmatch(UUID,identifier):
        raise ValueError("invalid scratch service identity")
    return f"deadlion-scratch-{token}-{identifier}.service"


def register_service(workdir):
    raw=os.environ.get("DL_SCRATCH_LEASE")
    if not raw:
        return None
    directory=Path(raw)
    token=os.environ["DL_SCRATCH_TOKEN"]
    guard=json.loads(os.environ["DL_SCRATCH_GUARD"])
    owner=lease(directory,token)
    if not workdir.resolve().is_relative_to(directory) or not process_alive(guard):
        raise ValueError("scratch service owner is unavailable")
    # Guard registration precedes evaluator launch, and therefore service
    # registration. Validate its exact PID/start identity.
    group=read_private(directory/f"group-{guard['pid']}-{guard['start']}.json")
    if group.get("token")!=token or group.get("boot")!=BOOT:
        raise ValueError("scratch guard identity changed")
    identifier=str(uuid.uuid4())
    name=service_name(token,identifier)
    path=directory/f"service-{identifier}.json"
    temporary=directory/f".service-register-{identifier}"
    try:
        fd=os.open(temporary,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
        with os.fdopen(fd,"w") as stream:
            json.dump(dict(token=token,boot=BOOT,identifier=identifier,unit=name,guard=guard),stream)
            stream.flush()
            os.fsync(stream.fileno())
        temporary.replace(path)
        parent=os.open(directory,os.O_RDONLY|os.O_DIRECTORY)
        try: os.fsync(parent)
        finally: os.close(parent)
    finally:
        temporary.unlink(missing_ok=True)
    return name,path,[str(directory),token,identifier]


def stop_service(unit):
    result=subprocess.run(["systemctl","--user","stop",unit],capture_output=True,text=True,timeout=4)
    if result.returncode==0:
        return
    observed=subprocess.run(["systemctl","--user","show",unit,"--property=LoadState","--property=ActiveState"],
                            capture_output=True,text=True,timeout=3)
    values=dict(line.split("=",1) for line in observed.stdout.splitlines() if "=" in line)
    if values.get("LoadState")=="not-found" or values.get("ActiveState") in ("inactive","failed"):
        return
    raise OSError("Unable to stop owned candidate service: "+unit+": "+result.stderr[-500:])


def stop_services(directory,token,boot):
    for path in directory.glob("service-*.json"):
        record=read_private(path)
        identifier=record["identifier"]
        if (record["token"]!=token or record["boot"]!=boot or path.name!=f"service-{identifier}.json" or
                record["unit"]!=service_name(token,identifier)):
            raise ValueError("scratch service ownership changed")
        stop_service(record["unit"])
        path.unlink(missing_ok=True)


@contextmanager
def service_lease(workdir, args):
    if not args:
        yield
        return
    directory,token,identifier=Path(args[0]),args[1],args[2]
    fd=os.open(directory/"worker.lock",os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
    try:
        fcntl.flock(fd,fcntl.LOCK_SH)
        lock=(directory/"worker.lock").lstat()
        actual=os.fstat(fd)
        if (lock.st_dev,lock.st_ino)!=(actual.st_dev,actual.st_ino):
            raise ValueError("scratch service lock replaced")
        lease(directory,token)
        record=read_private(directory/f"service-{identifier}.json")
        if record.get("unit")!=service_name(token,identifier) or record.get("token")!=token or record.get("boot")!=BOOT:
            raise ValueError("scratch service record changed")
        if not workdir.resolve().is_relative_to(directory) or not process_alive(record["guard"]):
            raise ValueError("scratch service owner is gone")
        done=threading.Event()
        def watch():
            while not done.wait(0.1):
                if not process_alive(record["guard"]):
                    # Exiting the systemd main process stops its cgroup
                    # (KillMode=control-group). Never keep writing to scratch.
                    os._exit(2)
        monitor=threading.Thread(target=watch,daemon=True)
        monitor.start()
        try:
            yield
        finally:
            done.set()
            monitor.join(timeout=0.5)
    finally:
        os.close(fd)
