"""Exercise engineering recovery through real OMP and a loopback scripted provider."""
from http.server import HTTPServer
import json
import queue
import shutil
import time
from pathlib import Path
import subprocess
import tempfile
import threading

from omp_engineering_smoke import PLUGIN, Transport, fixture, trial
from omp_receipt_smoke import transfer
from omp_refactoring_smoke import prepare
from omp_stability_smoke import environment, write


def checks_for(path, length):
    return {"name": f"{path} {length}", "type": "functional", "scope": [path], "argv": [
        "python3", "-c", f"from pathlib import Path; assert len(Path({path!r}).read_text().strip()) >= {length}",
    ]}


def lsp_recovery(root, server, edit_after_diagnostics=False):
    source, env = environment(root, server)
    file = "module.py"
    (source / "pyrightconfig.json").write_text('{"typeCheckingMode":"basic"}')
    (source / ".omp").mkdir()
    (source / ".omp/lsp.json").write_text(json.dumps({"servers": {
        name: {"disabled": True} for name in ("basedpyright", "pylsp", "ruff", "ty")
    }}))
    policy = root / "policy.json"
    policy.write_text(json.dumps({"checks": [checks_for(file, 1)]}))
    env["DL_ENGINEERING_POLICY"] = str(policy)
    inspect = ("lsp", {"action": "diagnostics", "file": file})
    # A cold server may still answer with the previous bytes. The controller
    # refuses that evidence; a real agent re-runs diagnostics and verifies again.
    steps = {0: write(file, 'value: int = "wrong"\n'), 1: inspect,
             4: write(file, "value: int = 2\n"), 5: inspect, 6: ("deadlion_verify", {}),
             7: inspect, 8: ("deadlion_verify", {}), 9: inspect, 10: ("deadlion_verify", {})}
    if edit_after_diagnostics:
        steps[9] = ("bash", {"command": 'printf \'value: int = "wrong again"\\n\' > module.py'})
    expected = "INCOMPLETE" if edit_after_diagnostics else "VERIFIED"
    report = trial(source, env, server, steps, expected, None)
    assert "reportAssignmentType" in server.context[2], server.context[2][-2500:]
    assert "DECOMPOSE" in server.context[4], server.context[4][-2500:]
    # The agent may have re-run diagnostics before the accepted verdict; read the
    # last verification result regardless of how many turns the cold server needed.
    verdict = next(data for raw in reversed(server.context) for msg in reversed(json.loads(raw))
                   if msg["role"] == "tool" and isinstance(msg.get("content"), str)
                   for data in [json.loads(msg["content"])] if isinstance(data, dict)
                   and "receipt" in data and "status" in data)
    assert verdict["status"] == ("NOT VERIFIED" if edit_after_diagnostics else "PASS"), verdict
    check, = [item for item in report["checks"] if item["name"] == "lsp " + file]
    assert check["status"] == ("NOT VERIFIED" if edit_after_diagnostics else "PASS"), check


def productive(root, server):
    source, env = environment(root, server)
    policy = root / "policy.json"
    policy.write_text(json.dumps({"checks": [checks_for("candidate", length) for length in (1, 2, 3)]}))
    options = {**env, "DL_ENGINEERING_POLICY": str(policy)}
    steps = {i: write("candidate", text + "\n") for i, text in [(0, ""), (2, "a"), (4, "ab"), (6, "abc")]}
    report = trial(source, options, server, steps, "VERIFIED", 8)
    task_path = root / "state/deadlion" / report["task"] / "task.json"
    task = json.loads(task_path.read_bytes())
    assert task["deadline"] is None and task["analysisMs"] is None and task["maxCorrections"] is None
    assert task["corrections"] == 3 and sum(r["progress"] for r in task["recovery"]["recent"]) == 2
    assert (source / "candidate").read_text() == "abc\n"

    policy.write_text(json.dumps({"checks": [checks_for("candidate", 4)]}))
    report = trial(source, options, server, {0: write("candidate", "bad"), 3: write("candidate", "good")},
                   "VERIFIED", 5)
    task = json.loads((root / "state/deadlion" / report["task"] / "task.json").read_bytes())
    assert [item["strategy"] for item in task["recovery"]["recent"]] == ["INVESTIGATE", "REPLACE"]
    assert "REPLACE" in server.context[3]

    policy.write_text(json.dumps({"checks": [checks_for("candidate", 10)]}))
    report = trial(source, options, server, {0: write("candidate", "a"), 2: write("candidate", "b"),
                                            4: write("candidate", "a")}, "INCOMPLETE", None)
    task = json.loads((root / "state/deadlion" / report["task"] / "task.json").read_bytes())
    assert task["recovery"]["lastDecision"]["cycle"], task["recovery"]

    check = checks_for("candidate", 4)
    check["argv"][2] = ("from pathlib import Path; import time; text = Path('candidate').read_text(); "
                        "time.sleep(3 if text != 'correct' else 0); assert text == 'correct'")
    policy.write_text(json.dumps({"operationSeconds": 1, "checks": [check]}))
    trial(source, options, server, {0: write("candidate", "bad"), 2: write("candidate", "correct")}, "VERIFIED", 4)
    assert "VERIFY_WITH_TOOL" in "".join(server.context)


def stage(identifier, scope, title, depends, check):
    return f"""### {identifier}: {title}
Files: {scope}
Change: {title}
Test: Verify {scope}.
Verify: Run the approved check.
Required: plan: {check}
Depends: {depends}
"""


def assert_waiting(verdict, directory, current):
    assert verdict["state"] == "WAITING" and verdict["status"] == "NOT VERIFIED", verdict
    assert verdict["scope"] == "campaign" and verdict["mission"] == current["id"], verdict
    assert "T1: DEFERRED" in verdict["reason"] and "T3 waits for T1" in verdict["reason"], verdict
    assert "/deadlion refactor retry" not in verdict["next"] and not (directory / "active.json").exists()
    blocker = current["blockers"]["T1"]
    attempt = json.loads((directory / blocker["record"]).read_bytes())
    failed = json.loads(Path(attempt["receipt"]).read_bytes())
    assert failed["task"] == blocker["task"] and failed["status"] != "PASS", failed
    result = current["results"]["T2"]
    passed = json.loads(Path(result["receipt"]).read_bytes())
    assert passed["task"] == result["task"] and passed["status"] == "PASS", passed
    assert passed["receiptScope"]["kind"] == "CHANGED_SCOPE" and passed["paths"] == result["paths"], passed


def campaign(root, server, replan=False, dirty=False, foreign=False):
    installed = installed_copy(root) if replan else PLUGIN
    source, env, session = prepare(root, server, installed)

    def command(message):
        result = subprocess.run(["omp", "--offline", "--no-judge", "--no-spotlight", "--resume", session, "-p", message],
                                cwd=source, env=env, capture_output=True, text=True, timeout=25)
        assert result.returncode == 0, result.stderr[-1400:]
        return result.stdout

    def run(steps, expected):
        server.steps, server.context, server.calls = steps, [], 0
        result = subprocess.run([PLUGIN / "omp/dl-omp", "--offline", "--resume", session, "--seconds", "28",
                                 "Continue the approved engineering mission."],
                                cwd=source, env=env, text=True, capture_output=True, timeout=35)
        verdict = json.loads(result.stdout)
        assert verdict["state"] == expected, (verdict, server.context[-2:], result.stderr[-1000:])
        return verdict

    head = "# Recovery\nGoal: Preserve the answer across independent changes\nStatus: approved\n\n"
    unavailable = {"name": "external suite", "type": "functional", "scope": ["broken.txt"],
                   "argv": ["missing-slopzero-fixture"]}
    good = checks_for("good.txt", 1)
    configuration = {"checks": [unavailable, good], "protectedPaths": ["storage-contract.json"]}
    first = stage("T1", "broken.txt", "Verify the blocked component", "—", unavailable["name"])
    second = stage("T2", "good.txt", "Improve the independent component", "—", good["name"])
    waiting = stage("T3", "later.txt", "Integrate dependencies", "T1, T2", good["name"])
    text = head + first + "\n" + second + "\n" + waiting
    if replan:
        first = stage("T1", "parts", "Integrate scalable computation", "—", "parts")
        text = head + first
        configuration["checks"] = [{"name": "parts", "scope": ["parts"], "type": "functional",
                                    "argv": ["python3", "-c", "from pathlib import Path; assert Path('candidate').is_file()"]}]
    Path(env["DL_ENGINEERING_POLICY"]).write_text(json.dumps(configuration))
    (source / "plan.md").write_text(text)
    (source / "operator-notes.txt").write_text("uncommitted user changes\n")
    command("/deadlion refactor start plan.md")
    directory, = (p for p in (root / "state/deadlion/refactoring").iterdir() if p.is_dir())
    baseline = (directory / "global.json").read_bytes()
    initial = json.loads((directory / "plan-state.json").read_bytes())
    command("/deadlion refactor run")

    if replan:
        prerequisite = stage("T4", "parts/kernel.txt", "Measure the isolated kernel", "—", "parts")
        proposal = text.replace("Depends: —", "Depends: T4") + "\n" + prerequisite
        steps = {1: ("deadlion_verify", {"action": "replan", "plan": proposal, "reason": "Isolate the kernel first"}),
                 2: write("parts/kernel.txt", "bounded kernel\n"),
                 4: write("parts/wrapper.txt", "preserves behavior\n")}
        verdict = run(steps, "VERIFIED")
        current = json.loads((directory / "plan-state.json").read_bytes())
        assert current["status"] == "COMPLETED" and set(current["results"]) == {"T1", "T4"}, current
        assert current["revision"] == 2 and (directory / "final-receipt.json").is_file()
        assert verdict["report"]["status"] == "PASS"
        check_campaign_upgrade(command, installed, directory)
    elif dirty:
        written = set()

        def legacy_steps(_step, _request):
            reservation = directory / "active.json"
            if not reservation.exists():
                return
            active = json.loads(reservation.read_bytes())
            if active["id"] != "T1" or "legacy" in written:
                return
            written.add("legacy")
            shutil.rmtree(root / "state/deadlion" / active["task"] / "checkpoint-bytes", ignore_errors=True)
            return write("broken.txt", "unverified candidate\n")

        verdict = run(legacy_steps, "INCOMPLETE")
        current = json.loads((directory / "plan-state.json").read_bytes())
        assert current["results"] == {} and current["milestones"] == {}, current
        assert (directory / "active.json").is_file()
        assert "Checkpoint bytes unavailable" in verdict["reason"], verdict
        assert (source / "broken.txt").read_text() == "unverified candidate\n"
        assert not (directory / "candidates").exists()
    elif foreign:
        written = set()

        def foreign_steps(_step, _request):
            reservation = directory / "active.json"
            if not reservation.exists():
                return
            identifier = json.loads(reservation.read_bytes())["id"]
            if identifier != "T1":
                return
            if "candidate" not in written:
                written.add("candidate")
                return write("broken.txt", "unverified candidate\n")
            if "foreign" not in written:
                written.add("foreign")
                return "bash", {"command": "printf 'user data\\n' > foreign.txt"}

        verdict = run(foreign_steps, "INCOMPLETE")
        current = json.loads((directory / "plan-state.json").read_bytes())
        assert (directory / "active.json").is_file()
        assert (source / "broken.txt").read_text() == "unverified candidate\n"
        assert (source / "foreign.txt").read_text() == "user data\n"
        assert "Ambiguous ownership" in verdict["reason"], verdict
        assert not (directory / "candidates").exists()
    else:
        sent = False

        def steps(_step, request):
            nonlocal sent
            if not sent and "Same mission" in json.dumps(request["messages"]):
                sent = True
                return write("good.txt", "good independent result\n")

        verdict = run(steps, "WAITING")
        current = json.loads((directory / "plan-state.json").read_bytes())
        assert_waiting(verdict, directory, current)
        assert current["status"] == "ACTIVE" and set(current["results"]) == {"T2"}, current
        assert current["milestones"]["T1"] == "DEFERRED" and "T3" not in current["results"]
        assert not (directory / "final-receipt.json").exists()
    assert initial["id"] == current["id"] and initial["baseline"] == current["baseline"]
    assert (directory / "global.json").read_bytes() == baseline
    assert (source / "operator-notes.txt").read_text() == "uncommitted user changes\n"


def bundle_campaign(root, server):
    source, env, session = prepare(root, server)
    (source / "artifacts").mkdir()
    (source / "artifacts/tracked.txt").write_text("original\n")
    (source / "settings.conf").write_text("missing\n")
    (source / "check_artifacts.py").write_text(
        "from pathlib import Path\nimport sys\n"
        "if Path('settings.conf').read_text().strip() != 'ready':\n"
        "    print('required capability unavailable: settings', file=sys.stderr)\n"
        "    sys.exit(1)\n"
        "assert Path('artifacts/text.txt').read_text() == 'candidate text\\n'\n"
        "assert Path('artifacts/blob.bin').read_bytes() == bytes([0, 1, 2, 255])\n"
        "assert Path('artifacts/tool.py').read_text() == \"#!/usr/bin/env python3\\nprint('candidate')\\n\"\n"
        "assert Path('artifacts/tracked.txt').read_text() == 'modified\\n'\n")
    fixture.git(source, "add", "artifacts", "settings.conf", "check_artifacts.py")
    fixture.git(source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                "commit", "-qm", "candidate fixture")
    gate = {"name": "artifacts gate", "type": "functional", "scope": ["artifacts"],
            "argv": ["python3", "check_artifacts.py"]}
    settings = {"name": "settings ready", "type": "functional", "scope": ["settings.conf"],
                "argv": ["python3", "-c",
                         "from pathlib import Path; assert Path('settings.conf').read_text().strip() == 'ready'"]}
    later = checks_for("later.txt", 1)
    Path(env["DL_ENGINEERING_POLICY"]).write_text(json.dumps(
        {"checks": [gate, settings, later], "protectedPaths": ["storage-contract.json"],
         "isolatedCheckout": str(source)}))
    plan = "# Bundle\nGoal: Preserve exact candidate bytes\nStatus: approved\n\n"
    plan += stage("T1", "artifacts", "Preserve the blocked component", "—", gate["name"]) + "\n"
    plan += stage("T2", "settings.conf", "Provide the capability", "—", settings["name"]) + "\n"
    plan += stage("T3", "later.txt", "Integrate dependencies", "T1, T2", later["name"])
    (source / "plan.md").write_text(plan)
    campaign_command(source, env, session, "/deadlion refactor start plan.md")
    directory, = (p for p in (root / "state/deadlion/refactoring").iterdir() if p.is_dir())
    baseline = (directory / "global.json").read_bytes()
    initial = json.loads((directory / "plan-state.json").read_bytes())
    campaign_command(source, env, session, "/deadlion refactor run")

    payload = {"artifacts/text.txt": b"candidate text\n",
               "artifacts/blob.bin": bytes([0, 1, 2, 255]),
               "artifacts/tool.py": b"#!/usr/bin/env python3\nprint('candidate')\n",
               "artifacts/tracked.txt": b"modified\n"}
    written = set()

    def steps(_step, _request):
        reservation = directory / "active.json"
        if not reservation.exists():
            return
        identifier = json.loads(reservation.read_bytes())["id"]
        if identifier == "T1" and "candidate" not in written:
            written.add("candidate")
            return "bash", {"command":
                "mkdir -p artifacts && printf 'candidate text\\n' > artifacts/text.txt && "
                "printf '\\000\\001\\002\\377' > artifacts/blob.bin && "
                "printf \"#!/usr/bin/env python3\\nprint('candidate')\\n\" > artifacts/tool.py && chmod 755 artifacts/tool.py && "
                "printf 'modified\\n' > artifacts/tracked.txt"}
        if identifier == "T2" and "settings" not in written:
            written.add("settings")
            return write("settings.conf", "ready\n")

    server.steps, server.context, server.calls = steps, [], 0
    result = subprocess.run([PLUGIN / "omp/dl-omp", "--offline", "--resume", session, "--seconds", "120",
                             "Continue the approved engineering mission."],
                            cwd=source, env=env, text=True, capture_output=True, timeout=130)
    verdict = json.loads(result.stdout)
    current = json.loads((directory / "plan-state.json").read_bytes())
    assert_waiting(verdict, directory, current)
    assert current["milestones"]["T1"] == "DEFERRED" and set(current["results"]) == {"T2"}, current
    assert current["id"] == initial["id"] and current["baseline"] == initial["baseline"]
    bundle, = (directory / "candidates").iterdir()
    manifest = json.loads((bundle / "manifest.json").read_bytes())
    assert manifest["checkpoint"] == initial["checkpoint"]
    blobs = {entry["path"]: (bundle / "blobs" / entry["sha256"]).read_bytes()
             for entry in manifest["entries"] if entry["kind"] == "file"}
    assert blobs == payload, sorted(blobs)
    mode = next(entry["mode"] for entry in manifest["entries"] if entry["path"] == "artifacts/tool.py")
    assert mode & 0o111 and mode & 0o777 == 0o755, oct(mode)
    # The verified checkpoint, not the Git index, is what the deferral restored.
    assert (source / "artifacts/tracked.txt").read_text() == "original\n"
    for path in ("artifacts/text.txt", "artifacts/blob.bin", "artifacts/tool.py"):
        assert not (source / path).exists(), path
    assert (source / "settings.conf").read_text() == "ready\n"

    inspected = json.loads(refactor_call(root, source, env, "reintegrate T1"))
    assert inspected["applied"] is False and inspected["candidate"], inspected
    assert [row["status"] for row in inspected["plan"]].count("APPLICABLE") == len(payload), inspected
    assert not (source / "artifacts/text.txt").exists()
    verified_checkpoint = (json.loads((directory / "plan-state.json").read_bytes()))["checkpoint"]
    # Crash a disposable verifier process after its first atomic replacement,
    # after publishing the application journal. Resume through real OMP.
    crash_plugin = installed_copy(root)
    bundle_module = crash_plugin / "omp/candidate-bundle.mjs"
    original = bundle_module.read_text()
    marker = "      await rename(temporary, full);"
    assert marker in original
    bundle_module.write_text(original.replace(marker, marker + '\n      process.kill(process.pid,"SIGKILL");', 1))
    helper = root / "crash-reintegration.mjs"
    helper.write_text("import {refactorCommand} from " + json.dumps(str(crash_plugin / "omp/refactor.mjs")) +
                      ";\nawait refactorCommand('refactor apply T1',{cwd:process.argv[2]});\n")
    interrupted = subprocess.run(["node", str(helper), str(source)], env=env, capture_output=True, timeout=60)
    assert interrupted.returncode == -9, interrupted.stderr[-2000:]
    journal = json.loads((directory / "plan-state.json").read_bytes())
    assert journal["reapplied"]["T1"]["status"] == "PENDING" and journal["checkpoint"] == verified_checkpoint
    campaign_command(source, env, session, "/deadlion refactor apply T1")
    assert json.loads((directory / "plan-state.json").read_bytes())["reapplied"]["T1"]["status"] == "APPLIED"
    for path, data in payload.items():
        assert (source / path).read_bytes() == data, path
    assert (source / "artifacts/tool.py").stat().st_mode & 0o777 == 0o755
    refactor_call(root, source, env, "retry T1")
    current = json.loads((directory / "plan-state.json").read_bytes())
    assert current["milestones"]["T1"] == "READY" and "T1" not in current.get("blockers", {}), current
    assert current["checkpoint"] == verified_checkpoint, "Unverified candidate must not replace checkpoint"
    campaign_command(source, env, session, "/deadlion refactor run")

    def resumed(_step, _request):
        reservation = directory / "active.json"
        if not reservation.exists():
            return
        if json.loads(reservation.read_bytes())["id"] == "T3" and "later" not in written:
            written.add("later")
            return write("later.txt", "complete\n")

    server.steps, server.context, server.calls = resumed, [], 0
    result = subprocess.run([PLUGIN / "omp/dl-omp", "--offline", "--resume", session, "--seconds", "120",
                             "Continue the approved engineering mission."],
                            cwd=source, env=env, text=True, capture_output=True, timeout=130)
    verdict = json.loads(result.stdout)
    assert verdict["state"] == "VERIFIED", (verdict, result.stderr[-1500:])
    current = json.loads((directory / "plan-state.json").read_bytes())
    assert current["status"] == "COMPLETED" and set(current["results"]) == {"T1", "T2", "T3"}, current
    assert (directory / "final-receipt.json").is_file()
    for path, data in payload.items():
        assert (source / path).read_bytes() == data, path
    assert (directory / "global.json").read_bytes() == baseline


def refactor_call(root, source, env, command):
    helper = root / "refactor-call.mjs"
    helper.write_text(
        "import { refactorCommand } from " + json.dumps(str(PLUGIN / "omp/refactor.mjs")) + ";\n"
        "console.log(await refactorCommand('refactor " + command + "', { cwd: process.argv[2] }));\n")
    result = subprocess.run(["node", str(helper), str(source)], env=env, capture_output=True, text=True,
                            timeout=60)
    assert result.returncode == 0, result.stderr[-1400:]
    return result.stdout.strip()


def campaign_output(source, env, session, message):
    result = subprocess.run(["omp", "--offline", "--no-judge", "--no-spotlight", "--resume", session, "-p", message],
                            cwd=source, env=env, capture_output=True, text=True, timeout=25)
    assert result.returncode == 0, result.stderr[-1400:]
    return result.stdout + result.stderr


def campaign_command(source, env, session, message):
    campaign_output(source, env, session, message)


def contract_call(root, task_directory, env, command):
    helper = root / "contract-call.mjs"
    helper.write_text(
        "import { EngineeringSession } from " + json.dumps(str(PLUGIN / "omp/performance.mjs")) + ";\n"
        "import { read } from " + json.dumps(str(PLUGIN / "omp/evidence.mjs")) + ";\n"
        "const task = await read(process.argv[2] + '/task.json');\n"
        "const session = new EngineeringSession({});\n"
        "console.log(await session.contract(task, process.argv[3]));\n")
    result = subprocess.run(["node", str(helper), str(task_directory), command], env=env,
                            capture_output=True, text=True, timeout=90)
    assert result.returncode == 0, result.stderr[-1400:]
    return result.stdout.strip()


def late_contract(root, server):
    source, env, session = prepare(root, server)
    fixture.git(source, "add", "-A")
    fixture.git(source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                "commit", "-qm", "approved baseline")
    (source / "indexed.py").write_bytes((PLUGIN / "evals/indexed-membership/indexed.py").read_bytes())
    fixture.git(source, "add", "indexed.py")
    fixture.git(source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                "commit", "-qm", "measured workload")
    base = fixture.git(source, "rev-parse", "HEAD")
    Path(env["DL_ENGINEERING_POLICY"]).write_text(json.dumps(
        {"mode": "Performance", "checks": [checks_for("candidate", 1)]}))
    verdict = root / "verdict.json"
    options = {**env, "DL_VERDICT_FILE": str(verdict)}
    command = ["omp", "--offline", "--no-judge", "--no-spotlight", "--resume", session, "-p"]

    def run(actions, state):
        server.steps, server.context, server.calls = actions, [], 0
        result = subprocess.run([*command, "Implement the candidate."], cwd=source, env=options,
                                capture_output=True, text=True, timeout=40)
        report = json.loads(verdict.read_bytes())
        assert result.returncode == 0 and report["state"] == state, (report, result.stderr[-1200:])
        return report

    first = run({0: write("candidate", "verified\n")}, "INCOMPLETE")
    path = root / "state/deadlion" / first["task"]
    original = json.loads((path / "task.json").read_bytes())
    assert original["mode"] == "Performance" and "contract" not in original and "approved" not in original
    receipts = {item.name: item.read_bytes() for item in path.glob("gate-*.json")}
    assert receipts

    late = source / ".performance/late"
    late.mkdir(parents=True)
    record = json.loads((PLUGIN / "evals/indexed-membership/contract.json").read_bytes())
    record["budget"] = {"peak_rss_kib": 98304}
    record["benchmark"] = {"baseline": ["python3", "scan.py"], "candidate": ["python3", "indexed.py"],
                           "expected": "expected", "candidate_root": ".", "candidate_files": ["indexed.py"]}
    (late / "contract.json").write_text(json.dumps(record))
    for name in ("input", "expected", "scan.py"):
        (late / name).write_bytes((PLUGIN / "evals/indexed-membership" / name).read_bytes())
    fixture.git(source, "add", ".performance")
    fixture.git(source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                "commit", "-qm", "late contract revision")
    revision = fixture.git(source, "rev-parse", "HEAD")

    proposed = json.loads(contract_call(root, path, env, "propose .performance/late/contract.json " + revision))
    assert proposed["revision"] == revision and proposed["challenge"]
    unchanged = json.loads((path / "task.json").read_bytes())
    assert unchanged["id"] == original["id"] and unchanged["base"] == original["base"] == base
    assert unchanged["baselineHash"] == original["baselineHash"]
    assert "approved" not in unchanged and unchanged["contractProposal"]["frozenHash"] == proposed["frozenHash"]
    assert {item.name: item.read_bytes() for item in path.glob("gate-*.json")} == receipts

    # The frozen copy, not the mutable fixture, is what approval binds.
    (late / "input").write_text("mutated fixture\n")
    tampered = Path(proposed["frozen"])
    tampered.write_text(tampered.read_text().replace('"peak_rss_kib": 98304', '"peak_rss_kib": 983040'))
    try:
        contract_call(root, path, env, "approve " + proposed["challenge"])
    except AssertionError as error:
        assert "Frozen contract fixtures changed" in str(error), error
    else:
        raise AssertionError("a tampered frozen contract was approved")

    late_again = json.loads(contract_call(root, path, env,
                                          "propose .performance/late/contract.json " + revision))
    try:
        contract_call(root, path, env, "approve " + "0" * 64)
    except AssertionError as error:
        assert "stale or tampered" in str(error), error
    else:
        raise AssertionError("a wrong challenge approved the contract")
    try:
        contract_call(root, path, env, "propose .performance/late/contract.json deadbeef")
    except AssertionError as error:
        assert "revision unavailable" in str(error), error
    else:
        raise AssertionError("an unavailable revision was proposed")

    (late / "input").write_bytes((PLUGIN / "evals/indexed-membership" / "input").read_bytes())
    approved = contract_call(root, path, env, "approve " + late_again["challenge"])
    assert approved == "Contract approved for " + original["id"], approved
    adopted = json.loads((path / "task.json").read_bytes())
    assert adopted["id"] == original["id"] and adopted["base"] == base
    assert adopted["baselineHash"] == original["baselineHash"]
    assert adopted["approvalHash"] == late_again["frozenHash"] and "baselineReceipt" not in adopted
    assert {item.name: item.read_bytes() for item in path.glob("gate-*.json")} == receipts

    # Contract approval authorizes frozen inputs, not every commit in HEAD.
    # A direct verifier command must still refuse an unreviewed checkout.
    blocked = subprocess.run([*command, "/deadlion verify"], cwd=source, env=options,
                             capture_output=True, text=True, timeout=60)
    assert blocked.returncode == 0, blocked.stderr[-1200:]
    unreviewed = json.loads((path / "task.json").read_bytes())
    assert "baselineReceipt" not in unreviewed, unreviewed
    assert "reviewedCheckout" not in unreviewed, unreviewed
    assert unreviewed["baselineHash"] == original["baselineHash"]
    assert {item.name: item.read_bytes() for item in path.glob("gate-*.json")} == receipts

    # Review the actual checkout separately; preserve the original baseline.
    resumed = subprocess.run([*command, "/deadlion resume"], cwd=source, env=options,
                             capture_output=True, text=True, timeout=30)
    assert resumed.returncode == 0, resumed.stderr[-1200:]
    reviewed = json.loads((path / "task.json").read_bytes())
    assert reviewed["reviewedCheckout"]["revision"] == revision, reviewed
    assert reviewed["base"] == base and reviewed["baselineHash"] == original["baselineHash"]

    baseline = subprocess.run([*command, "/deadlion verify"], cwd=source, env=options,
                              capture_output=True, text=True, timeout=60)
    assert baseline.returncode == 0, baseline.stderr[-1200:]
    measured = json.loads((path / "task.json").read_bytes())
    assert measured["baselineReceipt"], measured.get("designIssue")
    assert measured["id"] == original["id"]

    verified = subprocess.run([*command, "/deadlion verify"], cwd=source, env=options,
                              capture_output=True, text=True, timeout=60)
    assert verified.returncode == 0, verified.stderr[-1200:]
    latest = max(path.glob("gate-*.json"), key=lambda item: item.stat().st_mtime_ns)
    evidence = json.loads(latest.read_bytes())
    assert evidence["status"] == "PASS", evidence
    assert evidence["receiptScope"]["kind"] == "CHANGED_SCOPE"
    assert evidence["baselineHash"] == original["baselineHash"]

    # A fresh task on an unchanged checkout must never read as mission proof.
    subprocess.run([*command, "/deadlion new"], cwd=source, env=options, capture_output=True, text=True, timeout=20)
    fresh = run({}, "INCOMPLETE")
    fresh_path = root / "state/deadlion" / fresh["task"]
    assert fresh["task"] != original["id"]
    fresh_task = json.loads((fresh_path / "task.json").read_bytes())
    assert fresh_task["baselineHash"] != original["baselineHash"]
    assert fresh["report"]["receiptScope"]["kind"] == "UNCHANGED_CHECKOUT"
    fresh_receipt = max(fresh_path.glob("gate-*.json"), key=lambda item: item.stat().st_mtime_ns)
    assert json.loads(fresh_receipt.read_bytes())["receiptScope"]["kind"] == "UNCHANGED_CHECKOUT"



def artifact_policy_revision(root, server):
    """Use actual OMP operator commands and resume the original task."""
    import hashlib
    source, env, session = prepare(root, server)
    policy = Path(env["DL_ENGINEERING_POLICY"])
    policy.write_text(json.dumps({"maxCorrections": 0}))
    (source / ".deadlion").mkdir(exist_ok=True)
    (source / ".deadlion/policy.json").write_text('{"checks":[{"name":"unapproved","argv":["false"]}]}')
    (source / "reports/uiux").mkdir(parents=True, exist_ok=True)
    (source / "payload").write_text("approved payload")
    (source / "MANIFEST.sha256").write_text("old\n")
    acceptance = "reports/uiux/acceptance.json"
    (source / acceptance).write_text('{"automated":"NOT_RUN","hardware":"NOT_RUN"}')
    checker = root / "artifact-check.py"
    checker.write_text(
        "from pathlib import Path\nimport hashlib,json,sys\n"
        "if sys.argv[1]=='manifest':\n"
        "    assert Path('MANIFEST.sha256').read_text() == hashlib.sha256(Path('payload').read_bytes()).hexdigest()+'  payload\\n'\n"
        "else:\n"
        "    proof=json.loads(Path(sys.argv[2]).read_text())\n"
        "    actual=json.loads(Path('reports/uiux/acceptance.json').read_text())\n"
        "    assert proof['status']=='PASS' and proof['exitCode']==0\n"
        "    assert actual=={'automated':proof['status'],'hardware':'NOT_RUN'}\n")
    independent = root / "independent.json"
    result = subprocess.run(["python3", "-c", "assert 2+2==4; print('PASS')"], capture_output=True, text=True, check=True)
    independent.write_text(json.dumps({"status": result.stdout.strip(), "exitCode": result.returncode}))
    fixture.git(source, "add", "-A")
    fixture.git(source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "artifact baseline")
    verdict = root / "artifact-verdict.json"
    options = {**env, "DL_VERDICT_FILE": str(verdict)}
    command = ["omp", "--offline", "--no-judge", "--no-spotlight", "--resume", session, "-p"]

    def run(actions, state):
        server.steps, server.context, server.calls = actions, [], 0
        result = subprocess.run([*command, "Update verification artifacts."], cwd=source, env=options,
                                capture_output=True, text=True, timeout=40)
        report = json.loads(verdict.read_bytes())
        assert result.returncode == 0 and report["state"] == state, (report, result.stderr[-1500:])
        return report

    first = run({0: write("MANIFEST.sha256", "stale\n"),
                 1: write(acceptance, '{"automated":"PASS","hardware":"PASS"}')}, "INCOMPLETE")
    directory = root / "state/deadlion" / first["task"]
    original = json.loads((directory / "task.json").read_bytes())
    baseline = (directory / "baseline.json").read_bytes()
    receipt = Path(first["report"]["receipt"])
    previous = receipt.read_bytes()
    assert json.loads(previous)["effectivePolicy"]["projectPolicy"]["status"] == "INACTIVE"
    additions = [
        {"name":"manifest integrity","type":"artifact","scope":["MANIFEST.sha256"],
         "requirement":"Hash matches payload","argv":["python3",str(checker),"manifest"]},
        {"name":"acceptance integrity","type":"artifact","scope":[acceptance],
         "requirement":"Independent executed result and hardware NOT_RUN","argv":["python3",str(checker),"acceptance",str(independent)]}
    ]
    def operator(message):
        return subprocess.run([*command, message], cwd=source, env=options, capture_output=True,
                              text=True, timeout=30, check=True)
    operator("/deadlion policy propose " + json.dumps(additions))
    proposed = json.loads((directory / "task.json").read_bytes())
    assert proposed["policyProposal"]["additions"] == additions, proposed
    assert proposed["policy"] == original["policy"]
    # Read the operator challenge using the exact existing challenge function,
    # without editing any persisted task or executing a proposed checker.
    challenge = subprocess.check_output(["node", "--input-type=module", "-e",
        "import {readFileSync} from 'node:fs'; const {policyChallenge}=await import(process.argv[1]); "
        "const task=JSON.parse(readFileSync(process.argv[2])); console.log(policyChallenge(task,task.policyProposal));",
        str(PLUGIN / "omp/policy-revision.mjs"), str(directory / "task.json")], text=True).strip()
    operator("/deadlion policy approve " + challenge)
    adopted = json.loads((directory / "task.json").read_bytes())
    assert adopted["id"] == original["id"] and adopted["baselineHash"] == original["baselineHash"]
    assert adopted["policyRevisions"] and adopted["policy"]["checks"] == additions
    failed = run({}, "INCOMPLETE")
    assert failed["task"] == first["task"]
    checks = json.loads(Path(failed["report"]["receipt"]).read_bytes())["checks"]
    assert all(next(c for c in checks if c["name"]=="plan: "+check["name"])["status"]=="FAIL" for check in additions)
    digest = hashlib.sha256((source / "payload").read_bytes()).hexdigest()
    result = run({0: write("MANIFEST.sha256", digest+"  payload\n"),
                  1: write(acceptance, '{"automated":"PASS","hardware":"NOT_RUN"}')}, "VERIFIED")
    assert result["task"] == first["task"]
    report = json.loads(Path(result["report"]["receipt"]).read_bytes())
    assert report["receiptScope"]["kind"] == "CHANGED_SCOPE"
    assert set(report["paths"]) == {"MANIFEST.sha256", acceptance}
    assert report["effectivePolicy"]["revisions"] == 1
    assert (directory / "baseline.json").read_bytes() == baseline
    assert receipt.read_bytes() == previous


def campaign_artifact_policy(root, server):
    source, env, session = prepare(root, server)
    policy = Path(env["DL_ENGINEERING_POLICY"])
    manifest = "MANIFEST.sha256"
    (source / manifest).write_text("baseline\n")
    guard = dict(checks_for(manifest, 1), type="artifact", requirement="The manifest is nonempty.")
    second = checks_for("candidate", 1)
    policy.write_text(json.dumps({"maxCorrections":0,"checks":[guard,second]}))
    (source / "plan.md").write_text(
        "# Artifact policy\nGoal: Verify both stages without resetting the baseline\nStatus: approved\n\n"+
        stage("T1",manifest,"Validate manifest","—",guard["name"])+"\n"+
        stage("T2","candidate","Preserve candidate","T1",second["name"]))
    campaign_command(source,env,session,"/deadlion refactor start plan.md")
    directory, = (p for p in (root/"state/deadlion/refactoring").iterdir() if p.is_dir())
    global_before=(directory/"global.json").read_bytes()
    initial=json.loads((directory/"plan-state.json").read_bytes())
    campaign_command(source,env,session,"/deadlion refactor begin T1")
    verdict=root/"campaign-policy-verdict.json"
    options={**env,"DL_VERDICT_FILE":str(verdict)}
    command=["omp","--offline","--no-judge","--no-spotlight","--resume",session,"-p"]

    def run(actions,state):
        server.steps,server.context,server.calls=actions,[],0
        result=subprocess.run([*command,"Continue the approved campaign."],cwd=source,env=options,
                              capture_output=True,text=True,timeout=40)
        report=json.loads(verdict.read_bytes())
        assert result.returncode==0 and report["state"]==state,(report,result.stderr[-1500:])
        return report

    failed=run({0:write(manifest,"")},"INCOMPLETE")
    task_dir=root/"state/deadlion"/failed["task"]
    baseline=(task_dir/"baseline.json").read_bytes()
    old_receipt=Path(failed["report"]["receipt"])
    old_bytes=old_receipt.read_bytes()
    additions=[{"name":"manifest exact","type":"artifact","scope":[manifest],"requirement":"Exact content",
                "argv":["python3","-c","from pathlib import Path; assert Path('MANIFEST.sha256').read_text()=='ready\\n'"]}]
    campaign_command(source,env,session,"/deadlion policy propose "+json.dumps(additions))
    proposed=json.loads((task_dir/"task.json").read_bytes())
    assert proposed["policyProposal"]["campaign"]["id"]==initial["id"],proposed
    challenge=subprocess.check_output(["node","--input-type=module","-e",
        "import {readFileSync} from 'node:fs'; const {policyChallenge}=await import(process.argv[1]); "
        "const task=JSON.parse(readFileSync(process.argv[2])); console.log(policyChallenge(task,task.policyProposal));",
        str(PLUGIN/"omp/policy-revision.mjs"),str(task_dir/"task.json")],text=True).strip()
    campaign_command(source,env,session,"/deadlion policy approve "+challenge)
    result=run({0:write(manifest,"ready\n")},"VERIFIED")
    assert result["task"]==failed["task"] and (task_dir/"baseline.json").read_bytes()==baseline
    assert old_receipt.read_bytes()==old_bytes
    campaign_command(source,env,session,"/deadlion refactor begin T2")
    later=run({0:write("candidate","new independent stage\n")},"VERIFIED")
    later_task=json.loads((root/"state/deadlion"/later["task"]/"task.json").read_bytes())
    assert later_task["policy"]["checks"][-1]==additions[0]
    campaign_command(source,env,session,"/deadlion refactor verify")
    final=json.loads((directory/"final-receipt.json").read_bytes())
    evidence=json.loads(Path(final["receipt"]).read_bytes())
    assert final["status"]=="PASS",evidence
    assert any(c["name"]=="plan: manifest exact" and c["status"]=="PASS" for c in evidence["checks"])
    assert evidence["baselineHash"]==initial["baseline"]
    assert evidence["receiptScope"]["mission"]==initial["id"]
    assert (directory/"global.json").read_bytes()==global_before

def budget_resume(root, server):
    source, env, session = prepare(root, server)
    policy = Path(env["DL_ENGINEERING_POLICY"])
    policy.write_text(json.dumps({"seconds": 1, "checks": [checks_for("candidate", 4)]}))
    launch = [PLUGIN / "omp/dl-omp", "--offline", "--resume", session, "--seconds", "22"]
    server.steps, server.context, server.calls = {0: ("bash", {"command": "sleep 4"})}, [], 0
    process = subprocess.run([*launch, "Implement the requested edit."], cwd=source, env=env,
                             text=True, capture_output=True, timeout=27)
    paused = json.loads(process.stdout)
    assert paused["state"] in {"INCOMPLETE", "CANCELLED"} and paused.get("task"), paused
    path = root / "state/deadlion" / paused["task"] / "task.json"
    original = json.loads(path.read_bytes())
    command = ["omp", "--offline", "--no-judge", "--no-spotlight", "--resume", session, "-p"]
    subprocess.run([*command, "/deadlion budget seconds 15"], cwd=source, env=env,
                   capture_output=True, check=True, timeout=15)
    refreshed = json.loads(path.read_bytes())
    assert refreshed["deadline"] > original["deadline"] and refreshed["budgetChanges"]
    server.steps, server.context, server.calls = {0: write("candidate", "good recovery\n")}, [], 0
    process = subprocess.run([*launch, "Continue the same engineering task."], cwd=source, env=env,
                             text=True, capture_output=True, timeout=27)
    verdict = json.loads(process.stdout)
    assert verdict["state"] == "VERIFIED" and verdict["task"] == paused["task"], verdict
    final = json.loads(path.read_bytes())
    assert final["baselineHash"] == original["baselineHash"] and final["goal"] == original["goal"]


def installed_copy(root):
    return shutil.copytree(PLUGIN, root / "installed-plugin", ignore=shutil.ignore_patterns("__pycache__"))


def update_installation(plugin):
    adapter = plugin / "omp/commands.mjs"
    adapter.write_text(adapter.read_text() + "\n// Test verifier installation change\n")


def check_campaign_upgrade(command, installed, directory):
    comparison = directory / "comparison.json"
    update_installation(installed)
    command("/deadlion refactor report")
    stale = json.loads(comparison.read_bytes())
    assert stale["status"] == "NOT VERIFIED" and "predates the loaded verifier" in stale["staleInputs"], stale
    command("/deadlion refactor verify")
    refreshed = json.loads(comparison.read_bytes())
    assert refreshed["status"] == "VERIFIED" and refreshed["finalReceipt"] != stale["finalReceipt"], refreshed


def native_goal(root, server, approval_pending=False, verifier_changed=False):
    plugin = installed_copy(root) if verifier_changed else PLUGIN
    source, env = environment(root, server, plugin)
    profile = Path(env["PI_CODING_AGENT_DIR"]) / "config.yml"
    with profile.open("a") as stream:
        stream.write("goal:\n  enabled: true\n  continuationModes: [rpc]\n")
    policy = root / "policy.json"
    policy.write_text(json.dumps({} if approval_pending else {"checks": [checks_for("candidate", 4)]}))
    verdict = root / "verdict.json"
    options = {**env, "DL_ENGINEERING_POLICY": str(policy), "DL_VERDICT_FILE": str(verdict)}
    server.contracts = False
    server.steps, server.context, server.calls = {0: write("candidate", "bad")}, [], 0
    if verifier_changed:
        def update(_index, _request):
            if not server.calls:
                update_installation(plugin)
                return write("candidate", "bad")
        server.steps = update
    pending = "AWAITING_RESTART" if verifier_changed else "INCOMPLETE" if approval_pending else None
    process = subprocess.Popen(["omp", "--mode", "rpc", "--offline", "--no-judge", "--no-spotlight"],
                               cwd=source, env=options, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                               stderr=subprocess.DEVNULL, text=True)
    messages = queue.Queue()

    def receive():
        for line in process.stdout:
            try:
                messages.put(json.loads(line))
            except ValueError:
                continue

    def send(**fields):
        process.stdin.write(json.dumps(fields) + "\n")
        process.stdin.flush()

    def until(predicate):
        deadline = time.monotonic() + 16
        while time.monotonic() < deadline:
            event = messages.get(timeout=max(.01, deadline - time.monotonic()))
            if predicate(event):
                return event
        raise AssertionError("No matching OMP event")

    threading.Thread(target=receive, daemon=True).start()
    try:
        until(lambda event: event.get("type") == "ready")
        send(type="goal", op="create", id="create", objective="Implement the candidate and prove its required behavior.")
        first = until(lambda event: event.get("id") == "create" and event.get("type") == "response")
        assert first["success"]
        until(lambda event: event.get("type") == "session_settled" and verdict.exists())
        failed = json.loads(verdict.read_bytes())
        assert failed["state"] == (pending or "INCOMPLETE"), failed
        if verifier_changed:
            stored = root / "state/deadlion" / failed["task"] / "task.json"
            assert json.loads(stored.read_bytes())["corrections"] == 0, failed
        send(type="goal", op="get", id="goal")
        goal = until(lambda event: event.get("id") == "goal" and event.get("type") == "response")["data"]["goal"]
        assert goal["status"] == "active" and goal["id"] == first["data"]["goal"]["id"]
        task = write("notes.md", "# Independent work\n") if pending else write("candidate", "correct")
        server.steps = {server.calls: task}
        send(type="prompt", id="continue", message="Continue the existing OMP goal.")
        until(lambda event: event.get("type") == "session_settled")
        finished = json.loads(verdict.read_bytes())
        assert finished["state"] == (pending or "VERIFIED"), finished
        assert finished["task"] == failed["task"]
        if pending:
            assert (source / "notes.md").exists() == (not verifier_changed)
            assert finished["report"]["status"] == "NOT VERIFIED"
            send(type="goal", op="get", id="still-active")
            live = until(lambda event: event.get("id") == "still-active" and event.get("type") == "response")
            assert live["data"]["goal"]["status"] == "active"
            assert live["data"]["goal"]["id"] == goal["id"]
    finally:
        process.terminate()
        try:
            process.wait(timeout=4)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


def verifier_upgrade(root, server):
    installed = installed_copy(root)
    source, env, session = prepare(root, server, installed)
    approval = Path(env["DL_ENGINEERING_POLICY"])
    # Actual OMP home and custom profile configuration, not synthetic task.json
    # edits. The new verifier is loaded only after the native process restarts.
    configs = {root / ".omp/agent/lsp.json",
               Path(env["PI_CODING_AGENT_DIR"]) / "lsp.json"}
    for config in configs:
        config.parent.mkdir(parents=True, exist_ok=True)
        config.write_text('{"servers":{}}')
    oracle = root / "oracle.txt"
    oracle.write_text("correct")
    check = checks_for("candidate", 1)
    check["argv"][2] = f"from pathlib import Path; assert Path('candidate').read_text() == Path({str(oracle)!r}).read_text()"
    check["argv"].append(str(oracle))
    approval.write_text(json.dumps({"checks": [check]}))
    verdict = root / "verdict.json"
    options = {**env, "DL_VERDICT_FILE": str(verdict)}
    command = ["omp", "--offline", "--no-judge", "--no-spotlight", "--resume", session, "-p"]

    def steps(index, _request):
        if index == 0:
            return write("candidate", "correct")
        if index == 1:
            return "deadlion_verify", {}
        if index == 2:
            update_installation(installed)
            for config in configs:
                config.write_text('{"servers":{"ruff":{"disabled":true}}}')

    def run(actions, state, calls):
        server.steps, server.context, server.calls = actions, [], 0
        result = subprocess.run([*command, "Implement the candidate."], cwd=source, env=options,
                                text=True, capture_output=True, timeout=24)
        report = json.loads(verdict.read_bytes())
        assert result.returncode == 0 and report["state"] == state and server.calls == calls, (report, result.stderr, server.calls)
        return report

    stale = run(steps, "AWAITING_RESTART", 3)
    assert stale["report"]["failures"][0]["restartRequired"]
    path = root / "state/deadlion" / stale["task"]
    original = json.loads((path / "task.json").read_bytes())
    baseline = (path / "baseline.json").read_bytes()
    valid = run({}, "VERIFIED", 1)
    evidence = json.loads(Path(valid["report"]["receipt"]).read_bytes())
    assert valid["task"] == stale["task"] and evidence["paths"] == ["candidate"]
    assert evidence["baselineHash"] == original["baselineHash"] and (path / "baseline.json").read_bytes() == baseline
    assert evidence["integration"]["baseline"] == original["tools"]["integration"] != evidence["integration"]["verified"]
    assert any(check["name"] == "plan: candidate 1" and check["status"] == "PASS" for check in evidence["checks"])
    assert stale["report"]["receipt"] != valid["report"]["receipt"]
    updated = json.loads((path / "task.json").read_bytes())
    assert updated["deadline"] == original["deadline"]
    assert updated["maxCorrections"] == original["maxCorrections"]
    assert updated["goal"] == original["goal"]
    assert set(updated["inputRevisions"][-1]["changedInputs"]) == {str(p) for p in configs}, updated
    assert updated["inputRevisions"][-1]["baselineHash"] == original["baselineHash"]
    assert updated["inputRevisions"][-1]["after"]["integration"] == evidence["integration"]["verified"]

    oracle.write_text("changed")
    result = subprocess.run([*command, "/deadlion verify"], cwd=source, env=options,
                            text=True, capture_output=True, check=True, timeout=20)
    last = max(path.glob("gate-*.json"), key=lambda file: file.stat().st_mtime_ns)
    evidence = json.loads(last.read_bytes())
    assert evidence["status"] == "NOT VERIFIED" and \
        "Protected verification input changed" in evidence["checks"][0]["reason"], result
    assert str(oracle) in evidence["checks"][0]["reason"] and "requalification" in evidence["checks"][0]["reason"]
    assert (path / "baseline.json").read_bytes() == baseline


def import_recovery(root, server):
    source, env = environment(root, server)
    test = "tests/test_module_discovery_imports.py"
    ratchet = "tests/assertionless-tests-baseline.json"
    common = 'import importlib\nimport pytest\n\nMODULE_NAMES = ["json"] * 1376\n\ndef test_discovery():\n    assert MODULE_NAMES\n\n'
    old = common + '@pytest.mark.parametrize("name", MODULE_NAMES)\ndef test_a_module_imports(name):\n    importlib.import_module(name)\n'
    grouped = "import traceback\n" + common + '''@pytest.mark.parametrize("names", [MODULE_NAMES[i:i+30] for i in range(0, len(MODULE_NAMES), 30)])
def test_a_module_imports(names):
    failures = []
    for name in names:
        try:
            importlib.import_module(name)
        except Exception:
            failures.append(traceback.format_exc())
    if failures:
        pytest.fail("\\n".join(failures))
'''
    (source / "tests").mkdir()
    (source / test).write_text(old)
    (source / ratchet).write_text(json.dumps([test + "::test_a_module_imports", "tests/other.py::test_assertionless"]))
    fixture.git(source, "add", "tests")
    fixture.git(source, "-c", "user.name=Smoke", "-c", "user.email=test@fixture", "commit", "-qm", "original import tests")
    prepare_check = ("deadlion_verify", {"action": "characterize_imports", "path": test, "ratchet": ratchet})
    original = {}

    def steps(index, _request):
        if index in (4, 7, 12):
            file, = (root / "state/deadlion").glob("*/task.json")
            state = json.loads(file.read_bytes())
            if index == 4:
                original.update(task=state["id"], baseline=state["baselineHash"])
            return "bash", {"command": state["importCheck"]["command"]}
        return {
            0: write(test, grouped.replace('pytest.fail("\\n".join(failures))', "return")),
            1: write(ratchet, '["tests/other.py::test_assertionless"]'),
            3: prepare_check,
            5: write(test, grouped),
            6: prepare_check,
            8: ("deadlion_verify", {}),
            9: write(test, grouped + "\n# Checkout changed after the first receipt.\n"),
            10: ("deadlion_verify", {}),
            11: prepare_check,
            13: ("deadlion_verify", {}),
        }.get(index)

    report = trial(source, env, server, steps, "VERIFIED", None, "Group the import test and preserve its behavior.")
    assert report["task"] == original["task"] and report["baselineHash"] == original["baseline"], report
    assert "Group body does not match" in server.context[5] and "Establish scoped functional evidence" in server.context[3]
    assert "Establish scoped functional evidence" in json.loads(server.context[11])[-1]["content"]
    check, = [item for item in report["checks"] if item["name"] == "independent import characterization"]
    assert set(check["coverage"]["paths"]) == {test, ratchet}
    assert check["data"]["metrics"] == {"imports": 1376, "groups": 46, "injectedFailures": 2, "passed": 47}


def agent_campaign(root, server):
    source, env = environment(root, server)
    checks = [dict(checks_for(path, 1), eligibleFrom=f"T{i}")
              for i, path in enumerate(("api.txt", "storage.txt"), 1)]
    policy = root / "policy.json"
    policy.write_text(json.dumps({"checks": checks}))
    env["DL_ENGINEERING_POLICY"] = str(policy)
    plan = "# Campaign\nStatus: active\n\n"
    plan += stage("T1", "api.txt", "Implement API", "—", checks[0]["name"])
    plan += "\n" + stage("T2", "storage.txt", "Implement storage", "T1", checks[1]["name"])
    steps = {0: write("plan.md", plan), 1: ("deadlion_verify", {"action": "campaign", "path": "plan.md"}),
             2: write("api.txt", "api\n"), 3: ("deadlion_verify", {}),
             4: write("storage.txt", "storage\n"), 5: ("deadlion_verify", {})}
    goal = "Implement API and storage within the supplied constraints."
    report = trial(source, env, server, steps, "VERIFIED", None, goal)
    directory, = (entry for entry in (root / "state/deadlion/refactoring").iterdir() if entry.is_dir())
    state = json.loads((directory / "plan-state.json").read_bytes())
    initial = json.loads((directory / "global.json").read_bytes())
    assert state["status"] == "COMPLETED" and set(state["results"]) == {"T1", "T2"}
    assert state["goal"] == goal and "plan.md" not in initial["baseline"]["files"]
    assert report["baselineHash"] == state["baseline"] == initial["source"]


if __name__ == "__main__":
    with HTTPServer(("127.0.0.1", 0), Transport) as transport:
        threading.Thread(target=transport.serve_forever, daemon=True).start()
        for name, run in (("productive", productive), ("deferral", campaign),
                          ("replan", lambda root, server: campaign(root, server, True)),
                          ("dirty-checkpoint", lambda root, server: campaign(root, server, dirty=True)),
                          ("foreign-edit", lambda root, server: campaign(root, server, foreign=True)),
                          ("candidate-bundle", bundle_campaign), ("late-contract", late_contract),
                          ("artifact-policy-revision", artifact_policy_revision),
                          ("campaign-artifact-policy", campaign_artifact_policy),
                          ("budget", budget_resume), ("native-goal", native_goal), ("import-recovery", import_recovery),
                          ("native-goal-scope-gap", lambda root, server: native_goal(root, server, True)),
                          ("native-goal-verifier-upgrade", lambda root, server: native_goal(root, server, verifier_changed=True)),
                          ("verifier-upgrade", verifier_upgrade), ("agent-campaign", agent_campaign)):
            with tempfile.TemporaryDirectory(prefix="slopzero-") as temporary:
                run(Path(temporary), transport)
                print("PASSED", name)
        for case in ("automatic", "explicit", "artifact", "stale-input", "stale-source", "unrelated", "local-failure"):
            with tempfile.TemporaryDirectory(prefix="deadlion-receipt-") as temporary:
                transfer(Path(temporary), transport, case)
                print("PASSED receipt", case)
        for edit_after_diagnostics in (False, True):
            with tempfile.TemporaryDirectory(prefix="deadlion-lsp-recovery-") as temporary:
                lsp_recovery(Path(temporary), transport, edit_after_diagnostics)
                print("PASSED LSP recovery", "stale snapshot" if edit_after_diagnostics else "fresh diagnostics")
