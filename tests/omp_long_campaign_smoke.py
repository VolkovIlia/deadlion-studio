"""Exercise a long approved campaign in OMP RPC and native Goal modes."""
from http.server import HTTPServer
import json
import os
from pathlib import Path
import re
import queue
import subprocess
import tempfile
import threading
import time

from omp_engineering_smoke import PLUGIN, Transport, fixture, neighbour, trial
from omp_recovery_smoke import checks_for, stage
from omp_refactoring_smoke import prepare
from omp_stability_smoke import environment, write


def campaign_command(source, env, session, message, timeout=25):
    result = subprocess.run(["omp", "--offline", "--no-judge", "--no-spotlight", "--resume", session, "-p", message],
                            cwd=source, env=env, capture_output=True, text=True, timeout=timeout)
    assert result.returncode == 0, result.stderr[-1400:]


def long_correction(root, server):
    source, env = environment(root, server)
    policy = root / "policy.json"
    policy.write_text(json.dumps({"checks": [checks_for("candidate", n) for n in range(1, 19)]}))
    env["DL_ENGINEERING_POLICY"] = str(policy)
    server.steps = {n * 2: write("candidate", "x" * n + "\n") for n in range(19)}
    server.context, server.calls = [], 0
    result = subprocess.run([PLUGIN / "omp/dl-omp", "--offline", "--seconds", "180",
                             "Correct the candidate while preserving all approved checks."],
                            cwd=source, env=env, text=True, capture_output=True, timeout=190)
    verdict = json.loads(result.stdout)
    assert result.returncode == 0 and verdict["state"] == "VERIFIED", (verdict, result.stderr[-1500:])
    task = json.loads((root / "state/deadlion" / verdict["task"] / "task.json").read_bytes())
    assert task["corrections"] == 18, task["corrections"]
    assert (source / "candidate").read_text() == "x" * 18 + "\n"


def unborn_campaign(root, server):
    source, env = environment(root, server)
    project = root / "unborn"
    project.mkdir()
    fixture.git(project, "init", "-q")
    (project / "user-notes.txt").write_text("preserve dirty data\n")
    checks = [dict(checks_for(path, 1), eligibleFrom=f"T{i}")
              for i, path in enumerate(("first.txt", "second.txt"), 1)]
    plan = "# Unborn campaign\nGoal: Complete both stages\nStatus: approved\n\n"
    plan += stage("T1", "first.txt", "First stage", "—", checks[0]["name"]) + "\n"
    plan += stage("T2", "second.txt", "Second stage", "T1", checks[1]["name"])
    (project / "plan.md").write_text(plan)
    policy = root / "unborn-policy.json"
    policy.write_text(json.dumps({"checks": checks, "maxCorrections": 5, "operationSeconds": 23}))
    env["DL_ENGINEERING_POLICY"] = str(policy)
    trace = root / "unborn-events.jsonl"
    env["DL_TEST_TRACE"] = str(trace)
    neighbour(Path(env["PI_CODING_AGENT_DIR"]), trace)
    trial(project, env, server, {}, "VERIFIED", 1, prompt="Summarize the project.")
    session = next(json.loads(row)[3] for row in trace.read_text().splitlines()
                   if json.loads(row)[0] == "before_agent_start")
    campaign_command(project, env, session, "/deadlion refactor start plan.md")
    directory, = (p for p in (root / "state/deadlion/refactoring").iterdir() if p.is_dir())
    baseline = (directory / "global.json").read_bytes()
    original = json.loads((directory / "plan-state.json").read_bytes())
    assert json.loads(baseline)["baseline"]["base"] is None
    campaign_command(project, env, session, "/deadlion refactor begin T1")
    unborn_stage(project, env, session, server, "first.txt")
    fixture.git(project, "add", "first.txt")
    fixture.git(project, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                "commit", "-qm", "operator accepts first stage")
    campaign_command(project, env, session, "/deadlion refactor reconcile")
    campaign_command(project, env, session, "/deadlion refactor begin T2")
    unborn_stage(project, env, session, server, "second.txt")
    campaign_command(project, env, session, "/deadlion refactor verify")
    current = json.loads((directory / "plan-state.json").read_bytes())
    report = json.loads((directory / "comparison.json").read_bytes())
    assert current["id"] == original["id"] and current["baseline"] == original["baseline"]
    assert current["execution"]["operationMs"] == original["execution"]["operationMs"] == 23000
    assert all(json.loads((root / "state/deadlion" / row["task"] / "task.json").read_bytes())["maxCorrections"] == 5
               for row in current["results"].values())
    assert current["status"] == "COMPLETED" and report["status"] == "VERIFIED"
    assert report["mission"]["externalAcceptance"]["status"] == "NOT_RUN"
    assert set(current["results"]) == {"T1", "T2"} and (directory / "global.json").read_bytes() == baseline
    assert (project / "user-notes.txt").read_text() == "preserve dirty data\n"


def unborn_stage(project, env, session, server, path):
    server.steps, server.context, server.calls = {0: write(path, "verified\n")}, [], 0
    result = subprocess.run([PLUGIN / "omp/dl-omp", "--offline", "--resume", session, "--seconds", "30",
                             "Implement the selected milestone."],
                            cwd=project, env=env, text=True, capture_output=True, timeout=40)
    verdict = json.loads(result.stdout)
    assert result.returncode == 0 and verdict["state"] == "VERIFIED", (verdict, result.stderr[-1500:])


def configure_blocker(source, env, nested):
    prefix = "worker/" if nested else ""
    if nested:
        (source / "worker").mkdir()
    candidate, settings = prefix + "candidate", prefix + "settings.txt"
    blocked = {"name": "configured candidate", "type": "functional", "scope": [candidate],
               "argv": ["python3", "-c",
                        "from pathlib import Path; import sys; assert Path(sys.argv[1]).read_text() == 'ready'",
                        "settings.txt"]}
    if nested:
        blocked["cwd"] = "worker"
    checks = [dict(check, eligibleFrom=f"T{i}") for i, check in
              enumerate((blocked, checks_for(settings, 1), checks_for("result.txt", 1)), 1)]
    Path(env["DL_ENGINEERING_POLICY"]).write_text(json.dumps({"checks": checks}))
    plan = "# Reconsider blocker\nGoal: Complete the approved stages\nStatus: approved\n\n"
    plan += stage("T1", candidate, "Verify configured candidate", "—", blocked["name"]) + "\n"
    plan += stage("T2", settings, "Provide settings", "—", checks[1]["name"]) + "\n"
    plan += stage("T3", "result.txt", "Integrate the result", "T1", checks[2]["name"])
    (source / "plan.md").write_text(plan)
    return candidate, settings


def changed_blocker(root, server, nested=False):
    source, env, session = prepare(root, server)
    candidate, settings = configure_blocker(source, env, nested)
    campaign_command(source, env, session, "/deadlion refactor start plan.md")
    directory, = (p for p in (root / "state/deadlion/refactoring").iterdir() if p.is_dir())
    original = json.loads((directory / "plan-state.json").read_bytes())
    campaign_command(source, env, session, "/deadlion refactor run")
    visited, written = [], set()

    def steps(_step, _request):
        reservation = directory / "active.json"
        if not reservation.exists():
            return
        identifier = json.loads(reservation.read_bytes())["id"]
        if not visited or visited[-1] != identifier:
            visited.append(identifier)
        if identifier == "T1" and visited.count("T1") == 2 and identifier not in written:
            written.add(identifier)
            return write(candidate, "configured\n")
        if identifier == "T2" and identifier not in written:
            written.add(identifier)
            return write(settings, "ready")
        if identifier == "T3" and identifier not in written:
            written.add(identifier)
            return write("result.txt", "complete")

    server.steps, server.context, server.calls = steps, [], 0
    result = subprocess.run([PLUGIN / "omp/dl-omp", "--offline", "--resume", session, "--seconds", "120",
                             "Continue the approved engineering mission."],
                            cwd=source, env=env, capture_output=True, text=True, timeout=130)
    verdict = json.loads(result.stdout)
    if result.returncode != 0 or verdict["state"] != "VERIFIED":
        deferrals = [json.loads(path.read_bytes()) for path in (directory / "deferrals").glob("*.json")]
        raise AssertionError((verdict, result.stderr[-1500:], visited, deferrals))
    current = json.loads((directory / "plan-state.json").read_bytes())
    assert visited == ["T1", "T2", "T1", "T3"], visited
    assert current["id"] == original["id"] and current["baseline"] == original["baseline"]
    assert current["status"] == "COMPLETED" and set(current["results"]) == {"T1", "T2", "T3"}
    assert len(list((directory / "deferrals").glob("*.json"))) == 1
    assert len(list((directory / "reactivations").glob("*.json"))) == 1
    reactivation, = (json.loads(path.read_bytes()) for path in (directory / "reactivations").glob("*.json"))
    assert reactivation["changed"][0]["paths"] == [settings]
    assert (directory / "final-receipt.json").is_file()


def configure_capability(source, env):
    (source / "runner.py").write_text(
        "from pathlib import Path\nimport sys\n"
        "settings = Path(sys.argv[1]).read_text().strip()\n"
        "if settings != 'available':\n"
        "    print('required capability unavailable: missing-tool', file=sys.stderr)\n"
        "    sys.exit(1)\n"
        "candidate = Path('candidate')\n"
        "sys.exit(0 if candidate.is_file() and candidate.read_text().strip() == 'verified' else 1)\n")
    (source / "settings.conf").write_text("missing\n")
    gate = {"name": "capability gate", "type": "functional", "scope": ["candidate"],
            "argv": ["python3", "runner.py", "settings.conf"]}
    checks = [dict(check, eligibleFrom=f"T{i}") for i, check in
              enumerate((gate, checks_for("settings.conf", 1), checks_for("result.txt", 1)), 1)]
    Path(env["DL_ENGINEERING_POLICY"]).write_text(json.dumps({"checks": checks}))
    plan = "# Capability blocker\nGoal: Complete the approved stages\nStatus: approved\n\n"
    plan += stage("T1", "candidate", "Verify the capability gate", "—", gate["name"]) + "\n"
    plan += stage("T2", "settings.conf", "Restore the capability", "—", checks[1]["name"]) + "\n"
    plan += stage("T3", "result.txt", "Integrate the result", "T1", checks[2]["name"])
    (source / "plan.md").write_text(plan)


def capability_blocker(root, server):
    source, env, session = prepare(root, server)
    configure_capability(source, env)
    campaign_command(source, env, session, "/deadlion refactor start plan.md")
    directory, = (p for p in (root / "state/deadlion/refactoring").iterdir() if p.is_dir())
    original = json.loads((directory / "plan-state.json").read_bytes())
    campaign_command(source, env, session, "/deadlion refactor run")
    visited, written = [], set()

    def steps(_step, _request):
        reservation = directory / "active.json"
        if not reservation.exists():
            return
        identifier = json.loads(reservation.read_bytes())["id"]
        if not visited or visited[-1] != identifier:
            visited.append(identifier)
        if identifier == "T1" and visited.count("T1") == 2 and "candidate" not in written:
            written.add("candidate")
            return write("candidate", "verified\n")
        if identifier == "T2" and "verify" not in written:
            written.add("verify")
            return write("settings.conf", "available\n")
        if identifier == "T3" and "result" not in written:
            written.add("result")
            return write("result.txt", "complete\n")

    server.steps, server.context, server.calls = steps, [], 0
    result = subprocess.run([PLUGIN / "omp/dl-omp", "--offline", "--resume", session, "--seconds", "120",
                             "Continue the approved engineering mission."],
                            cwd=source, env=env, capture_output=True, text=True, timeout=130)
    verdict = json.loads(result.stdout)
    if result.returncode != 0 or verdict["state"] != "VERIFIED":
        deferrals = [json.loads(path.read_bytes()) for path in (directory / "deferrals").glob("*.json")]
        raise AssertionError((verdict, result.stderr[-1500:], visited, deferrals))
    current = json.loads((directory / "plan-state.json").read_bytes())
    assert visited == ["T1", "T2", "T1", "T3"], visited
    assert current["id"] == original["id"] and current["baseline"] == original["baseline"]
    assert current["status"] == "COMPLETED" and set(current["results"]) == {"T1", "T2", "T3"}
    assert len(list((directory / "deferrals").glob("*.json"))) == 1
    assert len(list((directory / "reactivations").glob("*.json"))) == 1
    reactivation, = (json.loads(path.read_bytes()) for path in (directory / "reactivations").glob("*.json"))
    assert reactivation["changed"][0]["paths"] == ["settings.conf"]
    assert (directory / "final-receipt.json").is_file()


def tool_blocker(root, server):
    source, env, session = prepare(root, server)
    binaries = root / "bin"
    binaries.mkdir()
    env["PATH"] = str(binaries) + os.pathsep + env["PATH"]
    unrelated = binaries / "ast-grep"
    unrelated.write_text("#!/bin/sh\nexit 0\n")
    unrelated.chmod(0o755)
    gate = {"name": "detekt gate", "type": "functional", "scope": ["candidate"],
            "argv": ["detekt", "--version"], "eligibleFrom": "T1"}
    other = dict(checks_for("other.txt", 1), eligibleFrom="T2")
    Path(env["DL_ENGINEERING_POLICY"]).write_text(json.dumps({"checks": [gate, other],
                                                           "isolatedCheckout": str(source)}))
    plan = "# Tools\nGoal: Recover a missing verification tool\nStatus: approved\n\n"
    plan += stage("T1", "candidate", "Verify the tool gate", "—", gate["name"]) + "\n"
    plan += stage("T2", "other.txt", "Independent work", "—", other["name"])
    (source / "plan.md").write_text(plan)
    campaign_command(source, env, session, "/deadlion refactor start plan.md")
    directory, = (p for p in (root / "state/deadlion/refactoring").iterdir() if p.is_dir())
    original = json.loads((directory / "plan-state.json").read_bytes())
    campaign_command(source, env, session, "/deadlion refactor run")
    written = set()

    def steps(_step, _request):
        reservation = directory / "active.json"
        if not reservation.exists():
            return
        identifier = json.loads(reservation.read_bytes())["id"]
        if identifier == "T1" and "candidate" not in written:
            written.add("candidate")
            return write("candidate", "attempted\n")
        if identifier == "T2" and "other" not in written:
            written.add("other")
            return write("other.txt", "independent\n")

    def run(actions):
        server.steps, server.context, server.calls = actions, [], 0
        result = subprocess.run([PLUGIN / "omp/dl-omp", "--offline", "--resume", session, "--seconds", "120",
                                 "Continue the approved engineering mission."],
                                cwd=source, env=env, text=True, capture_output=True, timeout=130)
        return json.loads(result.stdout), result.stderr[-1500:]

    verdict, failure = run(steps)
    assert verdict["state"] == "WAITING" and verdict["status"] == "NOT VERIFIED", (verdict, failure)
    assert verdict["mission"] == original["id"] and "/deadlion refactor retry" not in verdict["next"], verdict
    current = json.loads((directory / "plan-state.json").read_bytes())
    assert current["milestones"]["T1"] == "DEFERRED" and set(current["results"]) == {"T2"}, current
    assert current["blockers"]["T1"]["tools"]["detekt"]["status"] == "unavailable", current["blockers"]
    assert not list((directory / "reactivations").glob("*.json"))
    deferral, = (json.loads(path.read_bytes()) for path in (directory / "deferrals").glob("*.json"))
    assert deferral["tools"]["detekt"]["status"] == "unavailable"

    shim = binaries / "detekt"
    shim.write_text("#!/bin/sh\necho 'detekt 0.0.0'\n")
    shim.chmod(0o755)
    campaign_command(source, env, session, "/deadlion refactor run")
    current = json.loads((directory / "plan-state.json").read_bytes())
    assert current["milestones"]["T1"] == "READY", current["milestones"]
    reactivation, = (json.loads(path.read_bytes()) for path in (directory / "reactivations").glob("*.json"))
    assert reactivation["changed"][0]["tools"] == ["detekt"], reactivation
    assert reactivation["changed"][0]["paths"] == [], reactivation

    def second(_step, _request):
        reservation = directory / "active.json"
        if not reservation.exists():
            return
        if json.loads(reservation.read_bytes())["id"] == "T1" and "verified" not in written:
            written.add("verified")
            return write("candidate", "verified\n")

    verdict, failure = run(second)
    assert verdict["state"] == "AWAITING_APPROVAL" and verdict["status"] == "NOT VERIFIED", (verdict, failure)
    challenge = verdict["report"]["failures"][0]
    digest = challenge["requalification"]
    assert re.fullmatch(r"[0-9a-f]{64}", digest) and f"/deadlion requalify {digest}" in challenge["reason"], challenge
    campaign_command(source, env, session, "/deadlion requalify " + digest)
    campaign_command(source, env, session, "/deadlion refactor verify")
    current = json.loads((directory / "plan-state.json").read_bytes())
    assert current["status"] == "COMPLETED" and set(current["results"]) == {"T1", "T2"}, current
    assert current["id"] == original["id"] and current["baseline"] == original["baseline"]
    assert (directory / "final-receipt.json").is_file()
    final = json.loads((directory / "final-receipt.json").read_bytes())
    assert final["status"] == "PASS", final
    assert len(list((directory / "reactivations").glob("*.json"))) == 1


def long_campaign(root, server, goal=False):
    source, env, session = prepare(root, server)
    checks = [dict(checks_for(f"part-{n:02}.txt", 1), eligibleFrom=f"T{n}") for n in range(1, 13)]
    Path(env["DL_ENGINEERING_POLICY"]).write_text(json.dumps({"checks": checks}))
    plan = "# Long mission\nGoal: Verify all independent parts\nStatus: approved\n\n"
    plan += "\n".join(stage(f"T{n}", f"part-{n:02}.txt", f"Verify part {n}", "—", checks[n - 1]["name"])
                      for n in range(1, 13))
    (source / "plan.md").write_text(plan)

    campaign_command(source, env, session, "/deadlion refactor start plan.md")
    directory, = (p for p in (root / "state/deadlion/refactoring").iterdir() if p.is_dir())
    original = json.loads((directory / "plan-state.json").read_bytes())
    campaign_command(source, env, session, "/deadlion refactor run")
    attempts = {}

    def steps(_step, _request):
        reservation = directory / "active.json"
        if not reservation.exists():
            return
        active = json.loads(reservation.read_bytes())
        number = int(active["id"][1:])
        attempt = attempts.get(number, 0)
        attempts[number] = attempt + 1
        if attempt == 0:
            return write(f"part-{number:02}.txt", "" if number in (1, 6) else "verified\n")
        if attempt == 2 and number in (1, 6):
            return write(f"part-{number:02}.txt", "verified\n")

    server.steps, server.context, server.calls = steps, [], 0
    if goal:
        verdict = long_goal(source, env, session, root)
    else:
        result = subprocess.run([PLUGIN / "omp/dl-omp", "--offline", "--resume", session, "--seconds", "180",
                                 "Continue the approved engineering mission."],
                                cwd=source, env=env, text=True, capture_output=True, timeout=190)
        verdict = json.loads(result.stdout)
        assert result.returncode == 0, (verdict, result.stderr[-1500:])
    assert verdict["state"] == "VERIFIED", verdict
    current = json.loads((directory / "plan-state.json").read_bytes())
    assert current["status"] == "COMPLETED" and len(current["results"]) == 12, current
    assert current["id"] == original["id"] and current["baseline"] == original["baseline"]
    assert attempts[1] >= 3 and attempts[6] >= 3
    assert (directory / "final-receipt.json").is_file()


def split_suite_campaign(root, server):
    source, env, session = prepare(root, server)
    env["RUSTUP_HOME"] = os.environ.get("RUSTUP_HOME") or str(Path.home() / ".rustup")
    rust = configure_split_suite(source, env)
    # Cold Rust compilation is part of the baseline gate. This is a bounded
    # fixture watchdog, not a change to the plugin or mission budget.
    campaign_command(source, env, session, "/deadlion refactor start plan.md", timeout=120)
    directory, = (path for path in (root / "state/deadlion/refactoring").iterdir() if path.is_dir())
    original = json.loads((directory / "plan-state.json").read_bytes())
    campaign_command(source, env, session, "/deadlion refactor run")
    verdict = run_split_campaign(source, env, session, directory, server, rust)
    assert verdict["state"] == "VERIFIED", verdict
    verify_split_campaign(source, env, session, directory, original)


def configure_split_suite(source, env):
    (source / "src").mkdir()
    (source / ".gitignore").write_text("/target/\n/Cargo.lock\n")
    (source / "Cargo.toml").write_text(
        '[package]\nname = "mission-fixture"\nversion = "0.1.0"\nedition = "2021"\n')
    (source / "src/lib.rs").write_text(
        "pub fn answer() -> u8 { 0 }\n"
        "#[cfg(test)] mod tests {\n"
        "    #[test] fn regular() { assert_eq!(super::answer(), 0); }\n"
        "    #[test] #[ignore = \"exhaustive audit\"] fn ignored_oracle() "
        "{ assert_eq!(super::answer(), 0); }\n"
        "}\n")
    for number in range(1, 4):
        (source / f"part-{number}.txt").write_text("baseline\n")

    rust = ("pub fn answer() -> u8 { 42 }\n"
            "#[cfg(test)] mod tests {\n"
            "    #[test] fn regular() { assert_eq!(super::answer(), 42); }\n"
            "    #[test] #[ignore = \"exhaustive audit\"] fn ignored_oracle() "
            "{ assert_eq!(super::answer(), 42); }\n"
            "}\n")
    ignored = "tests::ignored_oracle"
    checks = [
        {"name": "normal Rust suite", "type": "functional", "argv": ["cargo", "test", "--offline", "--lib"],
         "scope": ["src/lib.rs"], "testGroup": "rust-audit", "expectedSkipped": [ignored]},
        {"name": "ignored Rust audit", "type": "functional",
         "argv": ["cargo", "test", "--offline", "--lib", "--", "--ignored"],
         "scope": ["src/lib.rs"], "testGroup": "rust-audit", "verifiesSkipped": [ignored]},
    ]
    for number in range(1, 4):
        path = f"part-{number}.txt"
        checks.append({"name": f"stage {number}", "type": "functional", "scope": [path],
                       "eligibleFrom": f"T{number + 1}",
                       "argv": ["python3", "-c",
                                f"from pathlib import Path; assert Path({path!r}).read_text() == 'verified\\n'"]})
    policy = Path(env["DL_ENGINEERING_POLICY"])
    policy.write_text(json.dumps({"checks": checks, "maxCorrections": 0}))
    plan = "# Four-stage Rust mission\nGoal: Verify the full mission on its final revision\nStatus: approved\n\n"
    plan += stage("T1", "src/lib.rs", "Run normal and ignored Rust tests",
                  "—", "normal Rust suite, plan: ignored Rust audit") + "\n"
    plan += "\n".join(stage(f"T{number + 1}", f"part-{number}.txt", f"Verify stage {number}",
                            "—", f"stage {number}") for number in range(1, 4))
    (source / "plan.md").write_text(plan)
    return rust


def run_split_campaign(source, env, session, directory, server, rust):
    writes = {}
    def actions(_step, _request):
        active = directory / "active.json"
        if not active.exists():
            return
        identifier = json.loads(active.read_bytes())["id"]
        if identifier in writes:
            return
        writes[identifier] = True
        if identifier == "T1":
            return write("src/lib.rs", rust)
        number = int(identifier[1:]) - 1
        return write(f"part-{number}.txt", "verified\n")

    server.steps, server.context, server.calls = actions, [], 0
    result = subprocess.run([PLUGIN / "omp/dl-omp", "--offline", "--resume", session, "--seconds", "180",
                             "Continue the approved four-stage mission."],
                            cwd=source, env=env, text=True, capture_output=True, timeout=190)
    assert result.stdout.strip(), (result.returncode, result.stderr[-1500:], server.calls)
    verdict = json.loads(result.stdout)
    assert result.returncode == 0, (verdict, result.stderr[-1500:])
    return verdict


def verify_split_campaign(source, env, session, directory, original):
    campaign_command(source, env, session, "/deadlion refactor verify", timeout=120)
    current = json.loads((directory / "plan-state.json").read_bytes())
    report = json.loads((directory / "comparison.json").read_bytes())
    final = json.loads((directory / "final-receipt.json").read_bytes())
    evidence = json.loads(Path(final["receipt"]).read_bytes())
    assert current["id"] == original["id"] and current["baseline"] == original["baseline"]
    assert current["status"] == "COMPLETED" and set(current["results"]) == {"T1", "T2", "T3", "T4"}
    assert report["status"] == "VERIFIED" and report["mission"]["codeVerification"] == "VERIFIED"
    assert report["mission"]["externalAcceptance"]["status"] == "NOT_RUN"
    checks_by_name = {check["name"]: check for check in evidence["checks"]}
    assert checks_by_name["composed functional suite rust-audit"]["status"] == "PASS"
    assert checks_by_name["plan: normal Rust suite"]["status"] == "WARNING"
    assert checks_by_name["plan: ignored Rust audit"]["status"] == "PASS"
    assert all(checks_by_name[f"plan: stage {number}"]["status"] == "PASS" for number in range(1, 4))
    first_receipt = Path(current["results"]["T1"]["receipt"])
    first_receipt.write_text("{}")
    campaign_command(source, env, session, "/deadlion refactor report")
    stale = json.loads((directory / "comparison.json").read_bytes())
    assert stale["status"] == "NOT VERIFIED" and "milestone receipt changed" in stale["staleInputs"]


def long_goal(source, env, session, root):
    profile = Path(env["PI_CODING_AGENT_DIR"]) / "config.yml"
    with profile.open("a") as stream:
        stream.write("goal:\n  enabled: true\n  continuationModes: [rpc]\n")
    verdict = root / "long-goal-verdict.json"
    events = queue.Queue()
    process = subprocess.Popen(["omp", "--mode", "rpc", "--offline", "--no-judge", "--no-spotlight", "--resume", session],
                               cwd=source, env={**env, "DL_VERDICT_FILE": str(verdict)}, stdin=subprocess.PIPE,
                               stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)

    def receive():
        for line in process.stdout:
            try:
                events.put(json.loads(line))
            except ValueError:
                continue

    def until(predicate):
        deadline = time.monotonic() + 180
        while time.monotonic() < deadline:
            event = events.get(timeout=max(.01, deadline - time.monotonic()))
            if predicate(event):
                return event
        raise AssertionError("No matching OMP goal event")

    threading.Thread(target=receive, daemon=True).start()
    try:
        until(lambda event: event.get("type") == "ready")
        process.stdin.write(json.dumps({"type": "goal", "op": "create", "id": "create",
                                        "objective": "Continue the approved engineering mission."}) + "\n")
        process.stdin.flush()
        response = until(lambda event: event.get("type") == "response" and event.get("id") == "create")
        assert response["success"], response
        until(lambda event: event.get("type") == "session_settled" and verdict.exists())
        return json.loads(verdict.read_bytes())
    finally:
        process.terminate()
        process.wait(timeout=10)


if __name__ == "__main__":
    with HTTPServer(("127.0.0.1", 0), Transport) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        for goal in (False, True):
            with tempfile.TemporaryDirectory(prefix="deadlion-long-") as directory:
                long_campaign(Path(directory), server, goal)
                print("PASSED", "native Goal" if goal else "unattended RPC", flush=True)
        with tempfile.TemporaryDirectory(prefix="deadlion-correction-") as directory:
            long_correction(Path(directory), server)
            print("PASSED 18 productive corrections in one task", flush=True)
        with tempfile.TemporaryDirectory(prefix="deadlion-blocker-") as directory:
            changed_blocker(Path(directory), server)
            print("PASSED reconsideration of a changed blocker", flush=True)
        with tempfile.TemporaryDirectory(prefix="deadlion-nested-blocker-") as directory:
            changed_blocker(Path(directory), server, nested=True)
            print("PASSED reconsideration of a nested check blocker", flush=True)
        with tempfile.TemporaryDirectory(prefix="deadlion-capability-blocker-") as directory:
            capability_blocker(Path(directory), server)
            print("PASSED reconsideration of a resolved capability blocker", flush=True)
        with tempfile.TemporaryDirectory(prefix="deadlion-tool-blocker-") as directory:
            tool_blocker(Path(directory), server)
            print("PASSED reconsideration of a missing verification tool", flush=True)
        with tempfile.TemporaryDirectory(prefix="deadlion-unborn-") as directory:
            unborn_campaign(Path(directory), server)
            print("PASSED unborn campaign through first commit", flush=True)
        with tempfile.TemporaryDirectory(prefix="deadlion-split-suite-") as directory:
            split_suite_campaign(Path(directory), server)
            print("PASSED composed Rust suite across four cumulative stages", flush=True)
