"""Exercise operator requalification of changed verification inputs through real OMP."""
from http.server import HTTPServer
import json
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import threading

from omp_engineering_smoke import PLUGIN, Transport
from omp_recovery_smoke import checks_for, installed_copy
from omp_refactoring_smoke import prepare
from omp_stability_smoke import write

CHALLENGE = re.compile(r"requalify ([0-9a-f]{64})")


def update_core(plugin):
    script = plugin / "skills/performance/scripts/call_paths.py"
    script.write_text(script.read_text() + "\n# Operator-accepted core revision\n")


def requalify(root, server):
    installed = installed_copy(root)
    source, env, session = prepare(root, server, installed)
    oracle = root / "oracle.txt"
    oracle.write_text("correct\n")
    check = checks_for("candidate", 1)
    check["argv"][2] = ("from pathlib import Path; assert Path('candidate').read_text() == "
                        f"Path({str(oracle)!r}).read_text()")
    check["argv"].append(str(oracle))
    Path(env["DL_ENGINEERING_POLICY"]).write_text(json.dumps({"checks": [check]}))
    verdict = root / "verdict.json"
    options = {**env, "DL_VERDICT_FILE": str(verdict)}
    command = ["omp", "--offline", "--no-judge", "--no-spotlight", "--resume", session, "-p"]

    def run(actions, state):
        server.steps, server.context, server.calls = actions, [], 0
        result = subprocess.run([*command, "Implement the candidate."], cwd=source, env=options,
                                capture_output=True, text=True, timeout=24)
        report = json.loads(verdict.read_bytes())
        assert result.returncode == 0 and report["state"] == state, (report, result.stderr[-1200:])
        return report

    first = run({0: write("candidate", "wrong\n")}, "INCOMPLETE")
    path = root / "state/deadlion" / first["task"]
    original = json.loads((path / "task.json").read_bytes())
    baseline = (path / "baseline.json").read_bytes()

    update_core(installed)
    (root / ".omp/agent").mkdir(parents=True, exist_ok=True)
    (root / ".omp/agent/lsp.json").write_text(json.dumps({"servers": {}}))
    challenged = run({}, "INCOMPLETE")
    reason = challenged["report"]["failures"][0]["reason"]
    assert "Verification inputs changed" in reason and "Deadlion Core" in reason, reason
    digest, = CHALLENGE.findall(reason)
    assert challenged["task"] == first["task"]

    operator = subprocess.run([*command, "/deadlion requalify " + digest], cwd=source, env=options,
                              capture_output=True, text=True, timeout=20)
    assert operator.returncode == 0, operator.stderr[-1200:]
    revised = json.loads((path / "task.json").read_bytes())
    assert revised["originalTools"] == original["tools"] and revised["tools"] != original["tools"]
    assert revised["inputRevisions"][-1]["cause"] == "operator requalification"
    assert revised["inputRevisions"][-1]["changedInputs"]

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

    # An operator-accepted revision cannot re-authorize an oracle change.
    oracle.write_text("changed")
    refused = run({}, "INCOMPLETE")
    protected = " ".join(str(item.get("reason")) for item in refused["report"]["failures"])
    assert "Protected verification input changed" in protected, protected
    assert str(oracle) in protected
    assert refused["task"] == first["task"]
    assert json.loads((path / "task.json").read_bytes())["tools"] == revised["tools"]


if __name__ == "__main__":
    with HTTPServer(("127.0.0.1", 0), Transport) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        with tempfile.TemporaryDirectory(prefix="deadlion-requalify-") as directory:
            requalify(Path(directory), server)
            print("PASSED operator requalification of changed verification inputs")
