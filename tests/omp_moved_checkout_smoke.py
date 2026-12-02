"""Exercise a checkout that moved under an unfinished task through real OMP.

An unfinished task keeps its original baseline on unexpected checkout movement.
An explicit continue records the operator decision to use the current checkout.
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


def command(source, env, session, prompt, verdict=None, timeout=24):
    options = {**env, **({"DL_VERDICT_FILE": str(verdict)} if verdict else {})}
    run = subprocess.run(["omp", "--offline", "--no-judge", "--no-spotlight", "--resume", session, "-p", prompt],
                         cwd=source, env=options, capture_output=True, text=True, timeout=timeout)
    assert run.returncode == 0, run.stderr[-1200:]
    return json.loads(verdict.read_bytes()) if verdict else run


def moved_checkout(root, server):
    source, env, session, prior, retained = stale_task(root, server)
    head = fixture.git(source, "rev-parse", "HEAD")

    server.steps, server.context, server.calls = {}, [], 0
    report = command(source, env, session, "Explain the checkout conflict.", root / "verdict.json")
    assert server.calls >= 1, "the provider must receive the diagnostic prompt"
    assert report["state"] == "INCOMPLETE", report
    assert "Checkout moved during unfinished mission" in report["reason"], report
    assert [p for p in (root / "state/deadlion").iterdir() if (p / "task.json").is_file()] == [prior]
    for name, content in retained.items():
        assert (prior / name).read_bytes() == content, f"previous {name} changed"
    server.steps, server.context, server.calls = {
        0: ("read", {"path":"candidate"}),
        1: ("write", {"path":"must-not-write.txt","content":"unexpected"}),
        2: ("bash", {"command":"touch must-not-shell.txt"}),
        3: ("deadlion_verify", {}),
    }, [], 0
    followup=command(source,env,session,"Inspect the conflict without changing anything.",root/"verdict.json")
    assert server.calls >= 5, server.context
    assert followup["state"]=="INCOMPLETE" and followup["task"]==prior.name
    assert not (source/"must-not-write.txt").exists()
    assert not (source/"must-not-shell.txt").exists()
    assert "Checkout review required" in "".join(server.context)
    assert fixture.git(source,"rev-parse","HEAD")==head
    for name,content in retained.items():
        assert (prior/name).read_bytes()==content, name


def interactive_conflict(root, server):
    """The actual PTY remains usable after two unreviewed-checkout prompts."""
    import time
    import pexpect

    source, env, session, prior, retained = stale_task(root, server)
    verdict = root / "tui-conflict-verdict.json"
    server.steps, server.context, server.calls = {}, [], 0
    trace = Path(env["DL_TEST_TRACE"])
    def stops():
        return sum(1 for line in trace.read_text().splitlines()
                   if json.loads(line)[:2] == ["session_stop", "main"])
    original_stops = stops()
    process = pexpect.spawn("omp", ["--offline", "--no-judge", "--no-spotlight", "--resume", session,
        "Explain why this checkout needs review."],
        cwd=str(source), env={**env, "TERM":"xterm-256color", "DL_VERDICT_FILE":str(verdict)},
        dimensions=(35,120), encoding="utf-8")
    frames = ""
    def wait_turn(count, stop_count):
        nonlocal frames
        deadline = time.monotonic() + 25
        while time.monotonic() < deadline:
            try:
                frames = (frames + process.read_nonblocking(65536,timeout=.2))[-30000:]
            except pexpect.TIMEOUT:
                pass
            if server.calls >= count and stops() >= stop_count and verdict.exists():
                # Drain the final TUI frame before sending the next keyboard input.
                for _ in range(5):
                    try:
                        frames = (frames + process.read_nonblocking(65536,timeout=.2))[-30000:]
                    except pexpect.TIMEOUT:
                        pass
                return
        raise AssertionError(("chat did not finish",count,server.calls,frames[-2500:]))
    try:
        wait_turn(1,original_stops+1)
        assert json.loads(verdict.read_bytes())["state"] == "INCOMPLETE"
        for index, prompt in enumerate(["Show my retained task", "Explain the next recovery step"],2):
            process.send(prompt)
            process.send("\r")
            wait_turn(index,original_stops+index)
            assert prompt in server.context[-1],server.context[-1][-3000:]
            assert json.loads(verdict.read_bytes())["task"] == prior.name
        for name,content in retained.items():
            assert (prior/name).read_bytes()==content,name
    finally:
        process.terminate(force=True)
    print("PASSED real TUI keyboard input after repeated checkout conflicts",flush=True)


def explicit_continue(root, server):
    source, env, session, prior, _ = stale_task(root, server)
    command(source, env, session, "/deadlion continue")
    report = command(source, env, session, "Continue the review.", root / "verdict.json")
    assert report["task"] == prior.name, "an explicit continue keeps the stored task"
    assert report["state"] == "VERIFIED", report
    saved=json.loads((prior/"task.json").read_bytes())
    assert saved["reviewedCheckout"]["revision"]==fixture.git(source,"rev-parse","HEAD")
    assert saved["reviewedCheckout"]["baselineHash"]==saved["baselineHash"]
    assert saved["base"]!=saved["reviewedCheckout"]["revision"]


def own_commits(root, server):
    source, env, session = prepare(root, server)
    policy = Path(env["DL_ENGINEERING_POLICY"])
    policy.write_text(json.dumps({"maxCorrections": 0, "checks": [
        {"name": name, "type": "functional", "scope": [name],
         "argv": ["python3", "-c", f"from pathlib import Path; p=Path({name!r}); assert not p.exists() or p.read_text()=='correct\\n'"]}
        for name in ("stage-a", "stage-b", "stage-c")
    ]}))
    # The first edit request begins a new implementation task; the previous
    # prepare() request was a verified read-only request.
    def run(actions, prompt):
        server.steps, server.context, server.calls = actions, [], 0
        return command(source, env, session, prompt, root / "own-verdict.json", timeout=40)

    def commit(name):
        return "bash", {"command": f"git add {name}; git -c user.email=fixture@test -c user.name=fixture commit -qm {name}"}

    unfinished = run({
        0: ("write", {"path":"stage-a","content":"correct\n"}),
        1: ("deadlion_verify", {}),
        2: commit("stage-a"),
        3: ("write", {"path":"stage-b","content":"correct\n"}),
        4: ("deadlion_verify", {}),
        5: commit("stage-b"),
        6: ("write", {"path":"stage-c","content":"unfinished\n"}),
    }, "Implement the full plan.")
    assert unfinished["state"] == "INCOMPLETE", unfinished
    directory = root / "state/deadlion" / unfinished["task"]
    task = json.loads((directory / "task.json").read_bytes())
    baseline = (directory / "baseline.json").read_bytes()
    assert len(task["commitProvenance"]) == 2, task
    report = run({0: ("write", {"path":"stage-c","content":"correct\n"})}, "Complete the full plan.")
    assert report["state"] == "VERIFIED" and report["task"] == unfinished["task"], report
    evidence = json.loads(Path(report["report"]["receipt"]).read_bytes())
    assert evidence["baselineHash"] == task["baselineHash"]
    assert set(evidence["paths"]) == {"stage-a","stage-b","stage-c"}, evidence
    assert (directory / "baseline.json").read_bytes() == baseline


if __name__ == "__main__":
    with HTTPServer(("127.0.0.1", 0), Transport) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        for name, run in (("moved", moved_checkout), ("explicit", explicit_continue), ("own-commits", own_commits), ("tui-conflict", interactive_conflict)):
            with tempfile.TemporaryDirectory(prefix=f"deadlion-moved-{name}-") as directory:
                run(Path(directory), server)
                print(f"PASSED {name} checkout handling", flush=True)
        print("PASSED a moved checkout retains the unfinished task until operator decision")
