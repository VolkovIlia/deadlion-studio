"""Selection of frozen benchmark dependency scopes (no benchmark execution)."""
import json
from pathlib import Path
import subprocess
import sys

import pytest

TOOLS = Path(__file__).resolve().parents[1] / "plugins/deadlion/skills/performance/scripts"
sys.path.insert(0, str(TOOLS))
from changed_contracts import check, selected_contracts

CONTRACT = ".performance/catalog/contract.json"
METADATA = {"EVIDENCE.md", "MANIFEST.sha256", "reports/uiux/acceptance.json",
            "reports/uiux/u0/gate-log.md", "reports/uiux/u0/screenshot.png"}


def git(root, *args):
    return subprocess.check_output(["git", "-C", str(root), "-c", "user.name=Fixture",
                                    "-c", "user.email=fixture@example.invalid", *args], text=True).strip()


@pytest.fixture
def repo(tmp_path, monkeypatch):
    git(tmp_path, "init", "-q")
    contract = tmp_path / CONTRACT
    contract.parent.mkdir(parents=True)
    spec = {"candidate_root": ".", "candidate": ["catalog_bench"],
            "candidate_files": ["catalog_bench"],
            "dependency_scope_complete": True,
            "dependency_paths": ["src/catalog.rs", "Cargo.toml", "shared", "workload.json"],
            "reviewed_non_dependency_paths": sorted(METADATA)}
    contract.write_text(json.dumps({"benchmark": spec}))
    git(tmp_path, "add", ".")
    git(tmp_path, "commit", "-qm", "approved contract")
    monkeypatch.setenv("DL_PERF_PROJECT_SCOPE", "conservative")
    return tmp_path, git(tmp_path, "rev-parse", "HEAD")


def test_reviewed_five_path_metadata_does_not_run_benchmark(repo, monkeypatch):
    root, revision = repo
    for name in METADATA:
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("changed")
    monkeypatch.chdir(root)
    report = check()
    assert report["status"] == "NOT APPLICABLE"
    assert report["approved_revision"] == revision
    reason, = report["selection"]
    assert reason["selected"] is False
    assert set(reason["reviewed_exclusions"]) == METADATA
    assert reason["unreviewed_paths"] == []


@pytest.mark.parametrize("changed", ["src/catalog.rs", "catalog_bench", "Cargo.toml",
                                    "shared/protocol.rs", "workload.json", "src/new_dependency.rs",
                                    CONTRACT])
def test_dependency_or_unreviewed_path_selects_contract(repo, changed):
    root, revision = repo
    rationale = []
    assert selected_contracts(root, revision, [CONTRACT], {changed}, rationale)
    assert rationale[0]["selected"]
    assert changed in rationale[0]["matched_paths"] + rationale[0]["unreviewed_paths"]


def test_cumulative_gate_cannot_skip_reviewed_metadata(repo, monkeypatch):
    root, revision = repo
    monkeypatch.setenv("DL_PERF_PROJECT_SCOPE", "1")
    rationale = []
    assert selected_contracts(root, revision, [CONTRACT], METADATA, rationale)
    assert rationale[0]["reason"] == "full baseline or cumulative mission"


def test_mutable_contract_cannot_exclude_a_new_path(repo):
    root, revision = repo
    path = root / CONTRACT
    record = json.loads(path.read_text())
    record["benchmark"]["reviewed_non_dependency_paths"].append("src/unknown.rs")
    path.write_text(json.dumps(record))
    assert selected_contracts(root, revision, [CONTRACT], {"src/unknown.rs"})
