"""Exercise the live Rust LSP verdict contract through real OMP."""
from http.server import HTTPServer
import json
from pathlib import Path
import shutil
import tempfile
import threading

from omp_engineering_smoke import Transport, fixture, trial
from omp_stability_smoke import environment, write

RUST_ANALYZER = shutil.which("rust-analyzer")
FILE = "src/lib.rs"
INITIAL = "pub fn answer() -> u32 {\n    42\n}\n"
BROKEN = "pub fn answer() -> u32 {\n    let value: u32 = \"wrong\";\n    value\n}\n"
CLEAN = "pub fn answer() -> u32 {\n    let value: u32 = 42;\n    value\n}\n"
CARGO = """[package]
name = "fixture"
version = "0.1.0"
edition = "2021"

[lib]
path = "src/lib.rs"
"""


def cargo_project(root, server):
    source, env = environment(root, server)
    (source / "src").mkdir(exist_ok=True)
    (source / "Cargo.toml").write_text(CARGO)
    (source / ".gitignore").write_text("target/\n")
    (source / FILE).write_text(INITIAL)
    import subprocess
    subprocess.run(["cargo", "generate-lockfile", "--offline"], cwd=source, check=True, capture_output=True)
    (source / ".omp").mkdir(exist_ok=True)
    (source / ".omp/lsp.json").write_text(json.dumps({"servers": {
        name: {"disabled": True} for name in ("basedpyright", "pylsp", "ruff", "ty", "clangd", "gopls")
    }}))
    return source, env


def diagnostics(source, env, server, steps, expected, calls):
    report = trial(source, env, server, steps, expected, calls)
    return report, [item for item in report["checks"] if item["name"] == "lsp " + FILE]


def semantic(root, report):
    task = json.loads((root / "state/deadlion" / report["task"] / "task.json").read_bytes())
    return task["semantic"][FILE]


def rust_verdict(root, server):
    source, env = cargo_project(root, server)
    policy = root / "policy.json"
    policy.write_text(json.dumps({"checks": [{"name": "lib compiles", "type": "functional", "scope": [FILE],
        "argv": ["cargo", "check", "--offline"]}]}))
    env = {**env, "DL_ENGINEERING_POLICY": str(policy)}
    inspect = ("lsp", {"action": "diagnostics", "file": FILE})
    report, checks = diagnostics(source, env, server,
        {0: write(FILE, BROKEN), 1: inspect, 2: ("deadlion_verify", {})}, "INCOMPLETE", None)
    check, = checks
    recorded = semantic(root, report)
    assert recorded["status"] == "FAIL" and "E0308" in recorded["output"], recorded
    assert check["status"] == "FAIL", check

    # A clean response is evidence only for the validated runtime contract.
    report, checks = diagnostics(source, env, server,
        {0: write(FILE, CLEAN), 1: inspect, 2: ("deadlion_verify", {})}, "INCOMPLETE", None)
    check, = checks
    runtime = json.loads((root / "state/deadlion" / report["task"] / "task.json").read_bytes())["tools"]["omp"]
    assert check["status"] == ("PASS" if runtime == "omp/19.3.0" else "INCONCLUSIVE"), check

    # An edit after the diagnostics snapshot invalidates the clean verdict.
    report, checks = diagnostics(source, env, server,
        {0: write(FILE, CLEAN), 1: inspect,
         2: ("bash", {"command": "printf 'pub fn answer() -> u32 { 0 }\\n' > src/lib.rs"}),
         3: ("deadlion_verify", {})}, "INCOMPLETE", None)
    assert all(item["status"] != "PASS" for item in checks), checks


def pending_response(root, server):
    source, env = cargo_project(root, server)
    policy = root / "policy.json"
    policy.write_text(json.dumps({"checks": [{"name": "lib compiles", "type": "functional", "scope": [FILE],
        "argv": ["cargo", "check", "--offline"]}]}))
    env = {**env, "DL_ENGINEERING_POLICY": str(policy)}
    report, checks = diagnostics(source, env, server,
        {0: write(FILE, BROKEN), 1: ("lsp", {"action": "diagnostics", "file": FILE}),
         2: ("deadlion_verify", {})}, "INCOMPLETE", None)
    assert all(item["status"] in {"FAIL", "INCONCLUSIVE", "NOT VERIFIED"} for item in checks), checks


if __name__ == "__main__":
    if not RUST_ANALYZER:
        print("SKIPPED live Rust LSP: rust-analyzer is not installed")
    else:
        with HTTPServer(("127.0.0.1", 0), Transport) as transport:
            threading.Thread(target=transport.serve_forever, daemon=True).start()
            for name, run in (("rust-verdict", rust_verdict), ("rust-pending", pending_response)):
                with tempfile.TemporaryDirectory(prefix="deadlion-rust-") as directory:
                    run(Path(directory), transport)
                    print("PASSED", name)
