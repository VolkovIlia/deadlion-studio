"""Exercise a checkout that moved under an unfinished task through real OMP.

An unresolved external checkout move must preserve the unfinished mission.
The operator can explicitly continue it or start separate work.
"""
from http.server import HTTPServer
import json
from pathlib import Path
import subprocess
import tempfile
import threading

from omp_engineering_smoke import Transport, fixture
from omp_refactoring_smoke import prepare


def stale_task(root, server):
    """Prepare an unfinished task whose baseline predates an upstream commit."""
    source, env, session = prepare(root, server)
    state = root / "state/deadlion"
    prior = next(state.iterdir())
    task = json.loads((prior / "task.json").read_bytes())
    task["state"] = "IMPLEMENTATION"
    task["last"] = {"status": "NOT VERIFIED", "reason": "unrelated upstream change"}
    (prior / "task.json").write_text(json.dumps(task))
    retained = {name: (prior / name).read_bytes() for name in ("task.json", "baseline.json")}
    (source / "unrelated.md").write_text("upstream\n")
    fixture.git(source, "add", "unrelated.md")
    fixture.git(source, "-c", "user.email=fixture@test", "-c", "user.name=fixture", "commit", "-qm", "external")
    return source, env, session, prior, retained


def command(source, env, session, prompt, verdict=None, timeout=24, allow_abort=False):
    options = {**env, **({"DL_VERDICT_FILE": str(verdict)} if verdict else {})}
    run = subprocess.run(["omp", "--offline", "--no-judge", "--no-spotlight", "--resume", session, "-p", prompt],
                         cwd=source, env=options, capture_output=True, text=True, timeout=timeout)
    if not allow_abort:
        assert run.returncode == 0, run.stderr[-1200:]
    return json.loads(verdict.read_bytes()) if verdict else run


def moved_checkout(root, server):
    source, env, session, prior, retained = stale_task(root, server)
    head = fixture.git(source, "rev-parse", "HEAD")

    report = command(source, env, session, "Continue the review.", root / "verdict.json", allow_abort=True)
    assert report["state"] == "INCOMPLETE" and report["task"] == prior.name, report
    for name, content in retained.items():
        assert (prior / name).read_bytes() == content, f"previous {name} changed"
    command(source, env, session, "/deadlion new")
    report = command(source, env, session, "Start separate work.", root / "new-verdict.json")
    assert report["state"] == "VERIFIED" and report["task"] != prior.name, report

    state = root / "state/deadlion"
    successor = json.loads((state / report["task"] / "task.json").read_bytes())
    supersedes = successor.get("supersedes") or {}
    assert supersedes.get("task") == prior.name, supersedes
    assert supersedes.get("paths") == ["unrelated.md"], supersedes
    assert successor["base"] == head, (successor["base"], head)
    for name, content in retained.items():
        assert (prior / name).read_bytes() == content, f"previous {name} changed"


def explicit_continue(root, server):
    source, env, session, prior, _ = stale_task(root, server)
    command(source, env, session, "/deadlion continue")
    report = command(source, env, session, "Continue the review.", root / "verdict.json")
    assert report["task"] == prior.name, "an explicit continue keeps the stored task"
    assert report["state"] == "VERIFIED", report


if __name__ == "__main__":
    with HTTPServer(("127.0.0.1", 0), Transport) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        for name, run in (("moved", moved_checkout), ("explicit", explicit_continue)):
            with tempfile.TemporaryDirectory(prefix=f"deadlion-moved-{name}-") as directory:
                run(Path(directory), server)
                print(f"PASSED {name} checkout handling", flush=True)
        print("PASSED a moved checkout preserves unfinished work until an explicit operator decision")
