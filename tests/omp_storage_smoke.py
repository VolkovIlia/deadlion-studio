"""Real OMP storage fault recovery and native candidate-service orphan cleanup.

The two storage faults are injected by an unchanged fixture-only tar wrapper.
No actual filesystem quota is changed or disk filled.
"""
from http.server import HTTPServer
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import tempfile
import threading
import time

from omp_engineering_smoke import PLUGIN, Transport, fixture, trial
from omp_stability_smoke import environment, write


def quota_recovery(root,server):
    source,env=environment(root,server)
    cache=root/"cache"
    env={**env,"XDG_CACHE_HOME":str(cache)}
    scratch=cache/"deadlion/scratch"
    # Exactly the real git archive / tar extraction path, with an injected
    # ENOSPC or EDQUOT stderr/exit. The wrapper's code is never changed.
    bin_dir=root/"bin"
    bin_dir.mkdir()
    fault=root/"storage-fault"
    fault.write_text("EDQUOT")
    tar=bin_dir/"tar"
    real_tar=shutil.which("tar")
    tar.write_text(
        "#!/usr/bin/env python3\nimport errno,os,sys\nfrom pathlib import Path\n"
        f"fault=Path({str(fault)!r})\n"
        "if '-x' in sys.argv and fault.is_file():\n"
        "    name=fault.read_text(); print('tar: Cannot write: '+name+': '+os.strerror(getattr(errno,name)),file=sys.stderr); sys.exit(2)\n"
        f"os.execv({real_tar!r},[{real_tar!r},*sys.argv[1:]])\n")
    tar.chmod(0o755)
    env["PATH"]=str(bin_dir)+":"+env["PATH"]
    protected=source/".performance/storage"
    protected.mkdir(parents=True)
    spec=json.loads((PLUGIN/"evals/indexed-membership/contract.json").read_bytes())
    spec["budget"]={"peak_rss_kib":100000}
    spec["benchmark"]=dict(candidate_root=".",candidate=["cat","candidate"],
                           candidate_files=["candidate"],baseline=["cat"],expected="expected")
    (protected/"contract.json").write_text(json.dumps(spec))
    for name in ("input","expected"):
        (protected/name).write_text("correct\n")
    (source/"candidate").write_text("before\n")
    fixture.git(source,"add",".performance","candidate")
    fixture.git(source,"-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","approved storage fixture")
    policy=root/"policy.json"
    policy.write_text(json.dumps({"maxCorrections":4}))
    env["DL_ENGINEERING_POLICY"]=str(policy)
    phase="first"
    original=None
    errors=[]
    sentinel=scratch/"unrelated"
    scratch.mkdir(parents=True,mode=0o700)
    sentinel.write_text("keep")

    def latest_failure():
        nonlocal original
        paths=list((root/"state/deadlion").glob("*/gate-*.json"))
        assert paths,"missing failed gate receipt"
        path=max(paths,key=lambda p:p.stat().st_mtime_ns)
        evidence=json.loads(path.read_bytes())
        check=next(c for c in evidence["checks"] if c["name"]=="approved contracts")
        assert evidence["status"]!="PASS" and check["status"]=="NOT VERIFIED",evidence
        assert check["data"]["failureKind"]=="INFRASTRUCTURE" and check["data"]["stage"]=="archive_extract",check
        assert check["data"]["errno"]==fault.read_text(),check
        assert check["data"]["errno"] in check["data"]["stderr"],check
        assert list(scratch.iterdir())==[sentinel],list(scratch.iterdir())
        identity=(evidence["task"],evidence["baselineHash"])
        if original is None:
            original=identity
        assert original==identity
        errors.append(check["data"]["errno"])

    def steps(index,request):
        nonlocal phase
        if index==0:
            return write("candidate","correct\n")
        if phase=="first":
            phase="edquot"
            return None
        if phase=="edquot":
            assert "ENVIRONMENT" in json.dumps(request["messages"])[-12000:],request
            latest_failure()
            fault.write_text("ENOSPC")
            phase="second"
            return "deadlion_verify",{}
        if phase=="second":
            phase="enospc"
            return None
        if phase=="enospc":
            assert "ENVIRONMENT" in json.dumps(request["messages"])[-12000:],request
            latest_failure()
            fault.unlink()
            phase="retry"
            return "deadlion_verify",{}
        return None

    report=trial(source,env,server,steps,"VERIFIED",None,seconds=90)
    assert errors==["EDQUOT","ENOSPC"],errors
    assert (report["task"],report["baselineHash"])==original
    assert report["receiptScope"]["kind"]=="CHANGED_SCOPE"
    assert next(c for c in report["checks"] if c["name"]=="approved contracts")["status"]=="PASS"
    assert sentinel.read_text()=="keep" and list(scratch.iterdir())==[sentinel]
    print("PASSED real OMP EDQUOT and ENOSPC archive failure, same mission recovery",flush=True)


def service_orphan(root):
    root.mkdir()
    scratch=root/"scratch"
    scratch.mkdir(mode=0o700)
    sentinel=scratch/"unrelated"
    sentinel.write_text("keep")
    candidate=root/"candidate"
    candidate.mkdir()
    script=candidate/"slow.py"
    script.write_text("import time; time.sleep(120)\n")
    scripts=PLUGIN/"skills/performance/scripts"
    node=root/"owner.mjs"
    node.write_text(
        "import {withScratch} from "+json.dumps(str(PLUGIN/"omp/scratch.mjs"))+";\n"
        "import {execute} from "+json.dumps(str(PLUGIN/"omp/process.mjs"))+";\n"
        "await withScratch(scratch=>execute(['python3','-c',"+
        json.dumps("import sys; sys.path.insert(0,"+repr(str(scripts))+"); from candidate_runner import execute; from pathlib import Path; execute(Path("+repr(str(candidate))+"),['slow.py'],['python3','slow.py'],b'',110,128)")+
        "],{scratch,timeout:120000}),"+json.dumps(str(scratch))+");\n")
    with subprocess.Popen(["node",str(node)],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL) as owner:
        unit=None
        try:
            deadline=time.monotonic()+15
            while time.monotonic()<deadline:
                records=list(scratch.glob("job-*/service-*.json"))
                if records:
                    unit=json.loads(records[0].read_bytes())["unit"]
                    state=subprocess.check_output(["systemctl","--user","show",unit,"--property=ActiveState","--value"],text=True).strip()
                    if state=="active":
                        break
                time.sleep(0.1)
            else:
                raise AssertionError("candidate service did not start")
            owner.kill()
            owner.wait(timeout=5)
            reaper=root/"reap.mjs"
            reaper.write_text("import {reapScratch} from "+json.dumps(str(PLUGIN/"omp/scratch.mjs"))+
                              ";\nawait reapScratch("+json.dumps(str(scratch))+");\n")
            deadline=time.monotonic()+15
            while time.monotonic()<deadline:
                subprocess.run(["node",str(reaper)],check=True,timeout=12)
                if list(scratch.iterdir())==[sentinel]:
                    break
                time.sleep(0.1)
            assert list(scratch.iterdir())==[sentinel]
            result=subprocess.run(["systemctl","--user","show",unit,"--property=ActiveState","--value"],
                                  capture_output=True,text=True)
            assert result.stdout.strip() in {"inactive","failed",""},result
            assert sentinel.read_text()=="keep"
        finally:
            if owner.poll() is None:
                owner.kill()
                owner.wait()
            if unit:
                subprocess.run(["systemctl","--user","stop",unit],capture_output=True,timeout=10)
    print("PASSED controller SIGKILL drains native systemd candidate service and scratch",flush=True)


if __name__=="__main__":
    with HTTPServer(("127.0.0.1",0),Transport) as transport:
        threading.Thread(target=transport.serve_forever,daemon=True).start()
        with tempfile.TemporaryDirectory(prefix="deadlion-storage-") as directory:
            root=Path(directory)
            quota_recovery(root,transport)
            service_orphan(root/"service-orphan")
