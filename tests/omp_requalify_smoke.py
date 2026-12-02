"""Exercise operator requalification of changed verification inputs through real OMP."""
from http.server import HTTPServer
import json
from pathlib import Path
import re
import subprocess
import tempfile
import threading

from omp_engineering_smoke import Transport
from omp_marketplace_upgrade_smoke import operator as operator_rpc
from omp_recovery_smoke import checks_for, installed_copy
from omp_refactoring_smoke import prepare
from omp_stability_smoke import write


def update_core(plugin):
    script = plugin / "skills/performance/scripts/call_paths.py"
    script.write_text(script.read_text() + "\n# Operator-accepted core revision\n")


def requalify(root, server):
    installed = installed_copy(root)
    source, env, session = prepare(root, server, installed)
    oracle = root / "approved" / "oracle.txt"
    oracle.parent.mkdir()
    oracle.write_text("correct\n")
    check = checks_for("candidate", 1)
    runs = root / "check-runs"
    check["argv"][2] = (f"from pathlib import Path; open({str(runs)!r}, 'a').write('run\\n'); "
                        "assert Path('candidate').read_text() == "
                        f"Path({str(oracle)!r}).read_text()")
    check["argv"].append(str(oracle))
    Path(env["DL_ENGINEERING_POLICY"]).write_text(json.dumps({"checks": [check]}))
    verdict = root / "verdict.json"
    options = {**env, "DL_VERDICT_FILE": str(verdict)}
    command = ["omp", "--offline", "--no-judge", "--no-spotlight", "--resume", session, "-p"]

    def run(actions, state, prompt="Implement the candidate."):
        server.steps, server.context, server.calls = actions, [], 0
        verdict.unlink(missing_ok=True)
        result = subprocess.run([*command, prompt], cwd=source, env=options,
                                capture_output=True, text=True, timeout=24)
        report = json.loads(verdict.read_bytes())
        assert result.returncode == 0 and report["state"] == state, (report, result.stderr[-1200:])
        return report

    first = run({0: write("candidate", "wrong\n")}, "INCOMPLETE")
    path = root / "state/deadlion" / first["task"]
    original = json.loads((path / "task.json").read_bytes())
    baseline = (path / "baseline.json").read_bytes()
    before = runs.read_bytes()

    update_core(installed)
    (root / ".omp/agent").mkdir(parents=True, exist_ok=True)
    (root / ".omp/agent/lsp.json").write_text(json.dumps({"servers": {}}))
    digest = review_pause(root, source, options, session, run, first, original, installed, runs, before, path)
    accepted_tools = rebind(source, options, command, first, path, digest, original, runs, before, baseline)
    oracle.write_text("changed")
    refused = run({}, "INCOMPLETE")
    protected = " ".join(str(item.get("reason")) for item in refused["report"]["failures"])
    assert "Protected verification input changed" in protected and str(oracle) in protected, protected
    assert refused["task"] == first["task"]
    assert json.loads((path / "task.json").read_bytes())["tools"] == accepted_tools


def review_pause(root, source, options, session, run, first, original, installed, runs, before, path):
    challenged = run({}, "AWAITING_APPROVAL")
    reason = challenged["report"]["failures"][0]["reason"]
    assert "Verification inputs changed" in reason and "Deadlion Core" in reason, reason
    digest = challenged["report"]["failures"][0]["requalification"]
    assert re.fullmatch(r"[0-9a-f]{64}", digest)
    assert challenged["task"] == first["task"]
    assert challenged["reason"].count("/deadlion requalify " + digest) == 1
    receipts = set(path.glob("gate-*.json"))

    def assert_paused():
        task = json.loads((path / "task.json").read_bytes())
        assert task["state"] == "AWAITING_APPROVAL" and not task.get("recovery", {}).get("pending"), task
        assert task["corrections"] == original["corrections"]
        assert task["tools"] == original["tools"] and runs.read_bytes() == before
        assert set(path.glob("gate-*.json")) == receipts

    assert_paused()
    for _ in range(2):
        run({}, "AWAITING_APPROVAL", "Continue.")
        assert_paused()
    wrong = ("1" if digest[0] == "0" else "0") + digest[1:]
    with operator_rpc(source, options, session) as slash:
        status = slash("/deadlion status")
        assert "AWAITING_APPROVAL · NOT VERIFIED" in status and status.count("/deadlion requalify ") == 1, status
        assert str(installed) in status and "Installation link:" in status and "omp plugin upgrade" not in status
        assert original["tools"]["integration"] in status
        assert "stale" in slash("/deadlion requalify " + wrong).lower()
        reject_policy(slash, options, digest)
    assert_paused()
    reject_oracle(root, source, options, session, digest, assert_paused)
    return digest


def reject_policy(slash, env, digest):
    policy = Path(env["DL_ENGINEERING_POLICY"])
    approved = policy.read_bytes()
    policy.write_text(json.dumps({"checks": []}))
    try:
        assert "operator policy changed" in slash("/deadlion requalify " + digest).lower()
    finally:
        policy.write_bytes(approved)


def reject_oracle(root, source, options, session, digest, assert_paused):
    oracle = root / "approved" / "oracle.txt"
    # Restoring the directory preserves the reviewed oracle's inode and ctime.
    saved = oracle.parent.rename(root / "original-approved")
    oracle.parent.mkdir()
    oracle.write_text("tampered\n")
    with operator_rpc(source, options, session) as slash:
        message = slash("/deadlion requalify " + digest)
        assert "Protected verification input changed" in message and str(oracle) in message, message
    assert_paused()
    oracle.unlink()
    oracle.parent.rmdir()
    saved.rename(oracle.parent)


def rebind(source, options, command, first, path, digest, original, runs, before, baseline):
    operator = subprocess.run([*command, "/deadlion requalify " + digest], cwd=source, env=options,
                              capture_output=True, text=True, timeout=20)
    assert operator.returncode == 0, operator.stderr[-1200:]
    revised = json.loads((path / "task.json").read_bytes())
    assert revised["originalTools"] == original["tools"] and revised["tools"] != original["tools"]
    assert revised["inputRevisions"][-1]["cause"] == "operator requalification"
    assert revised["inputRevisions"][-1]["changedInputs"]

    assert (source / "candidate").read_text() == "wrong\n"
    subprocess.run([*command, "/deadlion verify"], cwd=source, env=options,
                   check=True, capture_output=True, timeout=24)
    failed = json.loads(max(path.glob("gate-*.json"), key=lambda file: file.stat().st_mtime_ns).read_bytes())
    assert failed["task"] == first["task"] and failed["baselineHash"] == original["baselineHash"]
    assert failed["status"] != "PASS" and runs.read_bytes() != before, "the original failing bytes must be checked"

    # The same task and baseline verify again once the operator accepted the change.
    (source / "candidate").write_text("correct\n")
    verified = subprocess.run([*command, "/deadlion verify"], cwd=source, env=options,
                              capture_output=True, text=True, timeout=24)
    assert verified.returncode == 0, verified.stderr[-1200:]
    receipt = max(path.glob("gate-*.json"), key=lambda file: file.stat().st_mtime_ns)
    evidence = json.loads(receipt.read_bytes())
    assert evidence["status"] == "PASS", evidence
    assert evidence["task"] == first["task"] and evidence["baselineHash"] == original["baselineHash"]
    assert (path / "baseline.json").read_bytes() == baseline
    assert runs.read_bytes() != before, "approval never ran the project check"
    return revised["tools"]



if __name__ == "__main__":
    with HTTPServer(("127.0.0.1", 0), Transport) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        with tempfile.TemporaryDirectory(prefix="deadlion-requalify-") as directory:
            requalify(Path(directory), server)
            print("PASSED operator requalification of changed verification inputs")
