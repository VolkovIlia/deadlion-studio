"""Live OMP regressions for scoped coverage and staging identity."""
from http.server import HTTPServer
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading

from omp_engineering_smoke import PLUGIN, Transport, fixture, trial
from omp_public_command import command as operator_command


def environment(root, server, plugin=PLUGIN):
    profile, source = fixture.setup(root, server.server_port)
    config = profile / "config.yml"
    config.write_text(config.read_text() + "startup:\n  setupWizard: false\n")
    rustup_home = os.environ.get("RUSTUP_HOME", str(Path.home() / ".rustup"))
    env = {**os.environ, "HOME": str(root), "RUSTUP_HOME": rustup_home, "PI_CONFIG_DIR": str(root / ".omp"),
           "PI_CODING_AGENT_DIR": str(profile), "XDG_STATE_HOME": str(root / "state"),
           "FIXTURE_API_KEY": "unused"}
    env.pop("DL_ENGINEERING_POLICY", None)
    subprocess.run(["omp", "plugin", "link", plugin], cwd=source, env=env, check=True, capture_output=True)
    return source, env


def make_component(source, component, value):
    path = source / component
    path.mkdir()
    (path / "Makefile").write_text("test:\n\t@node --test --test-reporter=tap behavior.cjs\n")
    (path / "logic.cjs").write_text(f"module.exports = {value};\n")
    (path / "behavior.cjs").write_text("const test = require('node:test');\n"
                                      "const assert = require('node:assert/strict');\n"
                                      f"test('business invariant', () => assert.equal(require('./logic.cjs'), {value}));\n")


def approve(source, env, scopes, session=None):
    discovery = operator_command(source, env, "/deadlion setup", session)
    prefix = "/deadlion setup approve "
    line, = [row for row in discovery.splitlines() if row.startswith(prefix)]
    fingerprint, proposed = line[len(prefix):].split(" ", 1)
    selected = {key: paths for key, paths in json.loads(proposed).items() if set(paths) <= set(scopes)}
    assert selected and set().union(*map(set, selected.values())) == set(scopes), discovery
    message = operator_command(source, env, prefix + fingerprint + " " + json.dumps(selected), session)
    assert "Project-native tools approved" in message, message
    return message


def write(path, data):
    return "write", {"path": path, "content": data}


def coverage(source, env, server):
    make_component(source, "frontend", 1)
    make_component(source, "backend", 42)
    (source / "schemas").mkdir()
    approve(source, env, ["frontend"])
    report = trial(source, env, server, {0: write("backend/logic.cjs", "module.exports = 0;\n")}, "INCOMPLETE", 4)
    assert report["coverage"][0]["status"] == "NOT VERIFIED"
    assert "DECOMPOSE" in server.context[-1]
    assert any(c["status"] == "PASS" and c["coverage"]["paths"] == ["frontend"]
               for c in report["checks"] if c["name"].startswith("plan:"))
    (source / "backend/logic.cjs").write_text("module.exports = 42;\n")
    report = trial(source, env, server, {0: write("schemas/shared.proto", 'syntax = "proto3";\n')}, "INCOMPLETE", 4)
    assert report["coverage"][0]["affectedComponents"] == ["backend", "frontend"]
    assert "DECOMPOSE" in server.context[-1]
    approve(source, env, ["frontend", "backend"])
    report = trial(source, env, server, {0: write("backend/logic.cjs", "module.exports = 42; // preserved\n")}, "VERIFIED", None)
    assert report["coverage"][0]["status"] == "VERIFIED"
    report = trial(source, env, server, {0: write("schemas/shared.proto", 'syntax = "proto3";\npackage shared;\n')}, "VERIFIED", None)
    assert report["coverage"][0]["status"] == "VERIFIED"
    (source / "backend/behavior.cjs").write_text("require('node:test').skip('not run', () => {});\n")
    report = trial(source, env, server, {0: write("backend/logic.cjs", "module.exports = 42; // new edit\n")}, "INCOMPLETE", None)
    assert any(c.get("coverage", {}).get("execution", {}).get("incomplete") for c in report["checks"]), report["checks"]


def staged_mismatch(source, env, server):
    (source / "candidate").write_text("staged\n")
    fixture.git(source, "add", "candidate")
    path = source.parent / "operator-policy.json"
    path.write_text(json.dumps({"tests": ["python3", "-c",
        "from pathlib import Path; assert Path('candidate').read_text() == 'working\\n'"],
        "testsScope": ["candidate"], "maxCorrections": 0}))
    report = trial(source, {**env, "DL_ENGINEERING_POLICY": str(path)},
                   server, {0: write("candidate", "working\n")}, "INCOMPLETE", None)
    assert any(c["name"] == "index differs from tested files" for c in report["checks"])


def ignored_input(source, env, server):
    (source / ".gitignore").write_text("/build/\n")
    (source / "build").mkdir()
    (source / "build/oracle.txt").write_text("original\n")
    path = source.parent / "operator-policy.json"
    path.write_text(json.dumps({"tests": ["python3", "-c",
        "from pathlib import Path; assert Path('backend/logic.cjs').is_file()"],
        "testsScope": ["backend"], "verificationInputs": ["build/oracle.txt"], "maxCorrections": 0}))
    report = trial(source, {**env, "DL_ENGINEERING_POLICY": str(path)}, server,
                   {0: write("build/oracle.txt", "changed\n")}, "INCOMPLETE", None)
    assert any("Protected verification input changed" in c.get("reason", "") for c in report["checks"]), report["checks"]


def unborn_incremental(source, env, server):
    root = source.parent / "unborn"
    root.mkdir()
    fixture.git(root, "init", "-q")
    (root / "user-notes.txt").write_text("preserve untracked user data\n")
    policy = root.parent / "unborn-policy.json"
    policy.write_text(json.dumps({"tests": ["python3", "-c", "from pathlib import Path; assert Path('loops.py').is_file()"],
                                  "testsScope": ["loops.py"]}))
    steps = {0: ("bash", {"command": "printf 'table = {\"a\": 1}\\nfor k, v in table.items():\\n    print(v)\\n' > loops.py"}),
             1: ("bash", {"command": "printf 'table = {\"a\": 1}\\nfor v in table.values():\\n    print(v)\\n' > loops.py; "
                         "git add loops.py && git -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm first"})}
    report = trial(root, {**env, "DL_ENGINEERING_POLICY": str(policy)}, server, steps, "VERIFIED", 3)
    assert "PERF102" in server.context[1]
    assert report["baseline"] is None and report["paths"] == ["loops.py"]
    assert (root / "user-notes.txt").read_text() == "preserve untracked user data\n"
    assert fixture.git(root, "ls-files", "--others", "--exclude-standard").strip() == "user-notes.txt"


def cargo_library_scope(source, env, server):
    (source / "src").mkdir()
    (source / "scripts").mkdir()
    (source / ".gitignore").write_text("/target/\n")
    (source / "Cargo.toml").write_text('[package]\nname = "fixture"\nversion = "0.1.0"\nedition = "2021"\n')
    (source / "src/lib.rs").write_text("#[test]\nfn invariant() { assert_eq!(2 + 2, 4); }\n")
    (source / "scripts/package.sh").write_text("#!/bin/sh\nexit 0\n")
    cargo = subprocess.run(["cargo", "test", "--offline", "--lib"], cwd=source, env=env,
                           text=True, capture_output=True)
    assert cargo.returncode == 0, cargo.stderr or cargo.stdout
    fixture.git(source, "add", ".")
    fixture.git(source, "-c", "user.name=Smoke", "-c", "user.email=smoke@example.invalid", "commit", "-qm", "rust fixture")
    policy = source.parent / "rust-policy.json"
    config = {"tests": ["cargo", "test", "--offline", "--workspace", "--lib"], "testsScope": ["."], "maxCorrections": 0}
    policy.write_text(json.dumps(config))
    run_env = {**env, "DL_ENGINEERING_POLICY": str(policy)}
    report = trial(source, run_env, server, {0: write("scripts/package.sh", "#!/bin/sh\nexit 1\n")}, "INCOMPLETE", None)
    rust = next(c for c in report["checks"] if c["name"] == "functional tests")
    assert rust["status"] == "PASS" and rust["coverage"]["execution"]["passed"] > 0
    assert rust["coverage"]["scopeBasis"] == "operator-attested"
    artifact = next(row for row in report["coverage"] if row["path"] == "scripts/package.sh")
    assert artifact["status"] == "NOT VERIFIED" and "does not demonstrate" in artifact["reason"]
    checker = ("import subprocess, tarfile; "
               "subprocess.run(['sh', 'scripts/package.sh'], check=True); "
               "archive = tarfile.open('target/package.tar'); "
               "assert archive.getnames() == ['artifact']; "
               "assert archive.extractfile('artifact').read() == b'payload\\n'")
    config["checks"] = [{"name": "package", "type": "artifact", "argv": ["python3", "-c", checker],
                         "scope": ["scripts/package.sh"],
                         "requirement": "Build an archive and verify its exact payload."}]
    policy.write_text(json.dumps(config))
    report = trial(source, run_env, server, {}, "INCOMPLETE", None)
    assert next(c for c in report["checks"] if c["name"] == "plan: package")["status"] == "FAIL"
    script = "#!/bin/sh\nset -eu\nmkdir -p target\nprintf 'payload\\n' > target/artifact\ntar -cf target/package.tar -C target artifact\n"
    report = trial(source, run_env, server, {0: write("scripts/package.sh", script)}, "VERIFIED", None)
    check = next(c for c in report["checks"] if c["name"] == "plan: package")
    assert check["status"] == "PASS" and check["coverage"]["argv"] == ["python3", "-c", checker]
    assert check["coverage"]["type"] == "artifact"
    assert check["coverage"]["requirement"] == "Build an archive and verify its exact payload."
    assert check["coverage"]["execution"]["exitCode"] == 0
    assert next(row for row in report["coverage"] if row["path"] == "scripts/package.sh")["status"] == "VERIFIED"

    cargo_split_suite(source, env, server)


def cargo_split_suite(source, env, server):
    split_policy = source.parent / "rust-split-policy.json"
    ignored = "tests::ignored_oracle"
    checks = [
        {"name": "normal Rust suite", "type": "functional", "argv": ["cargo", "test", "--offline", "--lib"],
         "scope": ["src/lib.rs"], "testGroup": "rust-audit", "expectedSkipped": [ignored]},
        {"name": "ignored Rust audit", "type": "functional",
         "argv": ["cargo", "test", "--offline", "--lib", "--", "--ignored"],
         "scope": ["src/lib.rs"], "testGroup": "rust-audit", "verifiesSkipped": [ignored]},
    ]
    split_policy.write_text(json.dumps({"tests": ["cargo", "test", "--offline", "--lib"], "testsScope": ["."],
                                        "checks": checks, "maxCorrections": 0}))
    valid_suite = ("pub fn answer() -> u8 { 42 }\n"
                   "#[cfg(test)] mod tests {\n"
                   "    #[test] fn regular() { assert_eq!(super::answer(), 42); }\n"
                   "    #[test] #[ignore = \"exhaustive audit\"] fn ignored_oracle() "
                   "{ assert_eq!(super::answer(), 42); }\n"
                   "}\n")
    split_env = {**env, "DL_ENGINEERING_POLICY": str(split_policy)}
    report = trial(source, split_env, server, {0: write("src/lib.rs", valid_suite)}, "VERIFIED", None)
    assert next(row for row in report["coverage"] if row["path"] == "src/lib.rs")["status"] == "VERIFIED"
    assert any(check["name"] == "composed functional suite rust-audit" and check["status"] == "PASS"
               for check in report["checks"])
    assert next(check for check in report["checks"] if check["name"] == "functional tests")["status"] == "WARNING"

    mismatch_policy = source.parent / "rust-split-mismatch-policy.json"
    mismatch_policy.write_text(json.dumps({"tests": ["cargo", "test", "--offline", "--lib"], "testsScope": ["."],
                                           "checks": checks, "maxCorrections": 0}))
    split_env = {**env, "DL_ENGINEERING_POLICY": str(mismatch_policy)}
    changed_suite = valid_suite.replace("42", "43")
    changed_suite = changed_suite.replace(
        "}\n", "    #[test] #[ignore = \"unexpected\"] fn unexpected_skip() "
        "{ assert_eq!(super::answer(), 43); }\n}\n", 1)
    report = trial(source, split_env, server, {0: write("src/lib.rs", changed_suite)}, "INCOMPLETE", None)
    assert not any(check["name"] == "composed functional suite rust-audit" for check in report["checks"])
    assert next(row for row in report["coverage"] if row["path"] == "src/lib.rs")["status"] == "NOT VERIFIED"

    failing_policy = source.parent / "rust-split-failing-policy.json"
    failing_policy.write_text(json.dumps({"tests": ["cargo", "test", "--offline", "--lib"], "testsScope": ["."],
                                          "checks": checks, "maxCorrections": 0}))
    split_env = {**env, "DL_ENGINEERING_POLICY": str(failing_policy)}
    failing_audit = valid_suite.replace("42", "43").replace(
        "fn ignored_oracle() { assert_eq!(super::answer(), 43); }",
        "fn ignored_oracle() { assert_eq!(super::answer(), 0); }")
    report = trial(source, split_env, server, {0: write("src/lib.rs", failing_audit)}, "INCOMPLETE", None)
    audit = next(check for check in report["checks"] if check["name"] == "plan: ignored Rust audit")
    assert audit["status"] in {"FAIL", "NOT VERIFIED"}
    assert not any(check["name"] == "composed functional suite rust-audit" for check in report["checks"])


def cargo_integration_identity(source, env, server):
    (source / "src").mkdir()
    (source / "tests").mkdir()
    (source / ".gitignore").write_text("/target/\n/Cargo.lock\n")
    (source / "Cargo.toml").write_text('[package]\nname = "fixture"\nversion = "0.1.0"\nedition = "2021"\n')
    (source / "src/lib.rs").write_text("pub fn value() -> u8 { 0 }\n")
    (source / "tests/first.rs").write_text(
        "#[test] fn regular() { assert!(fixture::value() <= 2); }\n"
        "#[test] #[ignore] fn shared() { assert!(fixture::value() <= 2); }\n")
    (source / "tests/second.rs").write_text("#[test] fn shared() { assert!(fixture::value() <= 2); }\n")
    fixture.git(source, "add", ".")
    fixture.git(source, "-c", "user.name=Smoke", "-c", "user.email=smoke@example.invalid", "commit", "-qm", "integration fixture")
    policy = source.parent / "integration-policy.json"
    split_env = {**env, "DL_ENGINEERING_POLICY": str(policy)}
    checks = [
        {"name": "normal", "type": "functional", "argv": ["cargo", "test", "--offline", "--test", "first"],
         "scope": ["src/lib.rs"], "testGroup": "integration", "expectedSkipped": ["shared"]},
        {"name": "audit", "type": "functional",
         "argv": ["cargo", "test", "--offline", "--test", "first", "--", "--ignored"],
         "scope": ["src/lib.rs"], "testGroup": "integration", "verifiesSkipped": ["shared"]},
    ]
    policy.write_text(json.dumps({"checks": checks, "maxCorrections": 0}))
    report = trial(source, split_env, server, {0: write("src/lib.rs", "pub fn value() -> u8 { 1 }\n")}, "VERIFIED", None)
    assert any(check["name"] == "composed functional suite integration" and check["status"] == "PASS"
               for check in report["checks"])
    checks[0]["argv"] = ["cargo", "test", "--offline", "--tests"]
    checks[1]["argv"] = ["cargo", "test", "--offline", "--tests", "--", "--ignored"]
    policy.write_text(json.dumps({"checks": checks, "maxCorrections": 0}))
    report = trial(source, split_env, server, {0: write("src/lib.rs", "pub fn value() -> u8 { 2 }\n")}, "INCOMPLETE", None)
    assert not any(check["name"] == "composed functional suite integration" for check in report["checks"])
    assert next(row for row in report["coverage"] if row["path"] == "src/lib.rs")["status"] == "NOT VERIFIED"


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp, HTTPServer(("127.0.0.1", 0), Transport) as server:
        server.steps, server.context, server.calls, server.contracts = {}, [], 0, False
        threading.Thread(target=server.serve_forever, daemon=True).start()
        source, env = environment(Path(tmp), server)
        coverage(source, env, server)
        staged_mismatch(source, env, server)
        ignored_input(source, env, server)
        unborn_incremental(source, env, server)
        rust_root = Path(tmp) / "rust"
        rust_root.mkdir()
        rust_source, rust_env = environment(rust_root, server)
        cargo_library_scope(rust_source, rust_env, server)
        integration_root = Path(tmp) / "integration"
        integration_root.mkdir()
        integration_source, integration_env = environment(integration_root, server)
        cargo_integration_identity(integration_source, integration_env, server)
