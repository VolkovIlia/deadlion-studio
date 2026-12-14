"""Upgrade a local Marketplace plugin, then reopen the original OMP session."""
from contextlib import contextmanager
from http.server import HTTPServer
import json
import os
from pathlib import Path
from queue import Queue
import shutil
import subprocess
import tempfile
import threading
import time

from omp_engineering_smoke import PLUGIN, Transport, fixture, neighbour, trial


ID = "deadlion@deadlion-studio"


def release(catalog, version):
    plugin = catalog / "plugins/deadlion"
    for manifest in (plugin / ".claude-plugin/plugin.json", plugin / "package.json"):
        data = json.loads(manifest.read_bytes())
        manifest.write_text(json.dumps({**data, "version": version}))
    (catalog / ".claude-plugin/marketplace.json").write_text(json.dumps({
        "name": "deadlion-studio", "owner": {"name": "Upgrade fixture"},
        "plugins": [{"name": "deadlion", "source": "./plugins/deadlion", "version": version}]}))


@contextmanager
def operator(source, env, session):
    args = ["omp", "--mode", "rpc", "--offline", "--no-judge", "--no-spotlight", "--resume", session]
    with subprocess.Popen(args, cwd=source, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, text=True) as process:
        events = Queue()

        def listen():
            for line in process.stdout:
                events.put(json.loads(line))
            events.put(None)

        def command(message):
            process.stdin.write(json.dumps({"type": "prompt", "message": message}) + "\n")
            process.stdin.flush()
            deadline = time.monotonic() + 12
            while True:
                event = events.get(timeout=max(0, deadline - time.monotonic()))
                assert event is not None, "RPC stopped without an operator notification"
                if event.get("method") == "notify":
                    return event["message"]

        thread = threading.Thread(target=listen, daemon=True)
        thread.start()
        try:
            yield command
        finally:
            process.terminate()
            thread.join(timeout=3)


def environment(root, server):
    profile, source = fixture.setup(root, server.server_port)
    with (source / ".git/info/exclude").open("a") as ignore:
        ignore.write("\n/.omp/\n")
    config = profile / "config.yml"
    config.write_text(config.read_text() + "startup:\n  setupWizard: false\n")
    trace = root / "events.jsonl"
    neighbour(profile, trace)
    env = {**os.environ, "HOME": str(root), "PI_CONFIG_DIR": ".omp", "PI_CODING_AGENT_DIR": str(profile),
           "XDG_STATE_HOME": str(root / "state"), "FIXTURE_API_KEY": "unused", "DL_TEST_TRACE": str(trace)}
    env.pop("DL_ENGINEERING_POLICY", None)
    catalog = root / "marketplace"
    (catalog / ".claude-plugin").mkdir(parents=True)
    shutil.copytree(PLUGIN, catalog / "plugins/deadlion", ignore=shutil.ignore_patterns("__pycache__"))

    return source, env, catalog, trace


def upgrade(root, server):
    source, env, catalog, trace = environment(root, server)
    def omp(*args):
        return subprocess.run(["omp", *args], cwd=source, env=env, capture_output=True,
                              text=True, check=True, timeout=24).stdout

    def installed(version):
        row, = json.loads(omp("plugin", "list", "--json"))["marketplace"]
        entry, = row["entries"]
        assert row["id"] == ID and entry["scope"] == "project" and entry["version"] == version, row
        assert Path(entry["installPath"]).is_relative_to(root)
        return entry["installPath"]

    release(catalog, "1.0.0")
    omp("plugin", "marketplace", "add", str(catalog))
    omp("plugin", "install", "--scope=project", ID)
    old = installed("1.0.0")
    evidence = trial(source, env, server, {}, "VERIFIED", 1, prompt="Summarize the project.")
    session = next(json.loads(line)[3] for line in trace.read_text().splitlines()
                   if json.loads(line)[0] == "before_agent_start")
    task = root / "state/deadlion" / evidence["task"]
    baseline = (task / "baseline.json").read_bytes()
    receipts = {path: path.read_bytes() for path in task.glob("gate-*.json")}
    pinned = json.loads((task / "task.json").read_bytes())["tools"]["integration"]
    with operator(source, env, session) as command:
        def version():
            return json.loads(command("/deadlion doctor"))["version"]

        before = version()
        assert before["loaded"] == before["onDisk"] == "1.0.0" and before["pinned"] == pinned, before
        assert before["scope"] == "project" and before["source"] == old, before
        release(catalog, "1.0.1")
        route = ["omp plugin marketplace update deadlion-studio", f"omp plugin upgrade --scope=project {ID}",
                 "omp plugin list"]
        assert before["upgrade"][:3] == route, before
        for instruction in route:
            omp(*instruction.split()[1:])
        assert old != installed("1.0.1")
        during = version()
        assert during["loaded"] == "1.0.0" and during["onDisk"] == "1.0.1", during
    with operator(source, env, session) as command:
        after = json.loads(command("/deadlion doctor"))["version"]
        assert after["loaded"] == after["onDisk"] == "1.0.1" and after["pinned"] == pinned, after
    args = ["--offline", "--no-judge", "--no-spotlight", "--resume", session, "-p"]
    omp(*args, "/deadlion verify")
    new, = set(task.glob("gate-*.json")) - receipts.keys()
    report = json.loads(new.read_bytes())
    assert report["status"] == "PASS" and report["task"] == evidence["task"], report
    assert report["baselineHash"] == evidence["baselineHash"] and (task / "baseline.json").read_bytes() == baseline
    assert all(path.read_bytes() == data for path, data in receipts.items())


if __name__ == "__main__":
    with HTTPServer(("127.0.0.1", 0), Transport) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        with tempfile.TemporaryDirectory(prefix="deadlion-marketplace-upgrade-") as directory:
            upgrade(Path(directory), server)
            print("PASSED scoped offline Marketplace upgrade resumes the same task")
    from omp_triz_marketplace_smoke import smoke as triz_smoke

    with tempfile.TemporaryDirectory(prefix="deadlion-triz-marketplace-") as directory:
        triz_smoke(Path(directory))
