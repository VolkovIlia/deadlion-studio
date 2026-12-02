"""Exercise an OMP upgrade against an existing task through real OMP.

The task was persisted by an older runtime, so it pinned `omp/<version>` and the
runtime binary identity. Upgrading OMP must continue the same task: no
requalification, no new baseline, and earlier receipts stay byte-identical.
"""
from http.server import HTTPServer
import json
from pathlib import Path
import subprocess
import tempfile
import threading

from omp_engineering_smoke import Transport
from omp_recovery_smoke import installed_copy
from omp_refactoring_smoke import prepare


def live_version(env):
    out = subprocess.run(["omp", "--version"], env=env, capture_output=True, text=True, check=True).stdout
    return out.strip()


def upgrade(root, server):
    source, env, session = prepare(root, server, installed_copy(root))
    path = next((root / "state/deadlion").iterdir())
    original = json.loads((path / "task.json").read_bytes())
    baseline = (path / "baseline.json").read_bytes()
    receipt = max(path.glob("gate-*.json"), key=lambda file: file.stat().st_mtime_ns)
    evidence = receipt.read_bytes()

    original["tools"]["omp"] = "omp/19.3.0"
    original["tools"]["tools"]["omp"] = {"status": "installed", "path": "/opt/omp/19.3.0",
                                         "identity": [1, 2, 3, 4]}
    (path / "task.json").write_text(json.dumps(original))

    command = ["omp", "--offline", "--no-judge", "--no-spotlight", "--resume", session, "-p"]
    run = subprocess.run([*command, "/deadlion verify"], cwd=source, env=env,
                         capture_output=True, text=True, timeout=30)
    assert run.returncode == 0, run.stderr[-1200:]

    revised = json.loads((path / "task.json").read_bytes())
    assert revised["id"] == original["id"], "the same task must continue"
    assert revised["tools"]["omp"] == live_version(env), (revised["tools"].get("omp"), run.stderr[-600:])
    assert "omp" not in revised["tools"]["tools"], "the runtime binary is not an analyzer"
    assert not revised.get("inputRevisions"), revised.get("inputRevisions")
    assert (path / "baseline.json").read_bytes() == baseline, "the baseline receipt changed"
    assert receipt.read_bytes() == evidence, "an earlier receipt changed"

    newest = max(path.glob("gate-*.json"), key=lambda file: file.stat().st_mtime_ns)
    refreshed = json.loads(newest.read_bytes())
    assert refreshed["status"] == "PASS", refreshed
    assert refreshed["task"] == original["id"] and refreshed["baselineHash"] == original["baselineHash"]


if __name__ == "__main__":
    with HTTPServer(("127.0.0.1", 0), Transport) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        with tempfile.TemporaryDirectory(prefix="deadlion-upgrade-") as directory:
            upgrade(Path(directory), server)
            print("PASSED an OMP upgrade continues the task without requalification")
