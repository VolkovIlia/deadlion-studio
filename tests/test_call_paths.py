"""Exercise bounded cross-function rebuild detection on Rust call graphs."""
import json
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "plugins/deadlion/skills/performance/scripts/call_paths.py"

pytestmark = pytest.mark.skipif(not __import__("shutil").which("ast-grep"), reason="ast-grep required")


def analyse(tmp_path, files):
    result = subprocess.run([sys.executable, SCRIPT, tmp_path, *files], cwd=tmp_path,
                            capture_output=True, text=True)
    assert result.returncode == 0, result.stdout + result.stderr
    return json.loads(result.stdout)


def test_same_file_callback_rebuild_is_reported(tmp_path):
    (tmp_path / "engine.rs").write_text("""struct Engine { cells: Vec<u32>, score: u64 }
impl Engine {
    fn on_event(&mut self, value: u32) {
        self.cells.push(value);
        self.recompute_score();
    }
    fn recompute_score(&mut self) {
        for cell in &self.cells {
            self.score += u64::from(*cell);
        }
    }
}
""")
    report = analyse(tmp_path, ["engine.rs"])
    assert report["status"] == "CHECKED" and report["truncated"] is False
    finding, = report["findings"]
    assert (finding["rule"], finding["collection"], finding["line"]) == \
        ("dl-rust-cross-function-rebuild", "cells", 3)
    assert finding["growth"] == {"operation": "rebuild", "collection": "cells", "boundary": "callback"}


def test_incremental_helper_is_not_reported(tmp_path):
    (tmp_path / "incremental.rs").write_text("""struct Engine { cells: Vec<u32>, last: u32 }
impl Engine {
    fn on_event(&mut self, value: u32) {
        self.cells.push(value);
        self.apply_last();
    }
    fn apply_last(&mut self) {
        self.last = *self.cells.last().unwrap_or(&0);
    }
}
""")
    report = analyse(tmp_path, ["incremental.rs"])
    assert report == {"status": "CHECKED", "findings": [], "truncated": False}


def test_cross_file_helper_is_reported(tmp_path):
    (tmp_path / "engine.rs").write_text("""struct Engine { cells: Vec<u32> }
impl Engine {
    fn on_event(&mut self, value: u32) {
        self.cells.push(value);
        self.recompute_score();
    }
}
""")
    (tmp_path / "score.rs").write_text("""impl Engine {
    fn recompute_score(&mut self) {
        let snapshot = self.cells.clone();
        let _ = snapshot.len();
    }
}
""")
    report = analyse(tmp_path, ["engine.rs", "score.rs"])
    finding, = report["findings"]
    assert (finding["file"], finding["collection"], finding["via"]) == ("engine.rs", "cells", "recompute_score")


def test_bounded_graph_is_reported_as_truncated(tmp_path):
    helpers = "\n".join(f"    fn step{index}(&mut self) {{ self.step{index + 1}(); }}" for index in range(70))
    (tmp_path / "chain.rs").write_text(f"""struct Engine {{ cells: Vec<u32> }}
impl Engine {{
    fn on_event(&mut self, value: u32) {{
        self.cells.push(value);
        self.step0();
    }}
{helpers}
    fn step70(&mut self) {{
        for cell in &self.cells {{
            let _ = cell;
        }}
    }}
}}
""")
    report = analyse(tmp_path, ["chain.rs"])
    assert report["status"] == "CHECKED"
    assert report["truncated"] is True, report
    assert report["findings"] == [], report


def test_unknown_helper_is_not_assumed_cheap(tmp_path):
    (tmp_path / "opaque.rs").write_text("""struct Engine { cells: Vec<u32> }
impl Engine {
    fn on_event(&mut self, value: u32) {
        self.cells.push(value);
        self.trait_defined_elsewhere();
    }
}
""")
    report = analyse(tmp_path, ["opaque.rs"])
    assert report["status"] == "CHECKED" and report["findings"] == []


def test_borrowed_field_into_full_read_helper(tmp_path):
    (tmp_path / "engine.rs").write_text("""struct Engine { cells: Vec<u32> }
impl Engine {
    fn on_event(&mut self, value: u32) {
        self.cells.push(value);
        self.recompute_score();
    }
    fn recompute_score(&mut self) {
        let _ = count(&self.cells);
    }
}
fn count(items: &[u32]) -> usize { items.iter().count() }
""")
    report = analyse(tmp_path, ["engine.rs"])
    assert any(row["collection"] == "cells" for row in report["findings"])


def test_document_growth_and_incremental_variant(tmp_path):
    (tmp_path / "document.rs").write_text("""struct Document { text: String }
impl Document {
    fn apply(&mut self, value: &str) {
        let old = self.text.clone();
        self.insert(value);
        let _ = old.len();
    }
    fn insert(&mut self, value: &str) { self.text.push_str(value); }
    fn cheap(&mut self, value: &str) {
        self.text.push_str(value);
        let _ = self.text.len();
    }
}
""")
    # Full-state cloning in a caller with mutation in a delegated helper.
    report = analyse(tmp_path, ["document.rs"])
    finding, = report["findings"]
    assert (finding["symbol"], finding["collection"], finding["via"]) == ("apply", "text", "insert")
    assert [row["symbol"] for row in finding["witness"]] == ["apply", "insert"]
    (tmp_path / "document.rs").write_text((tmp_path / "document.rs").read_text().replace(
        "self.insert(value);", "self.text.push_str(value);"))
    report = analyse(tmp_path, ["document.rs"])
    assert [(row["symbol"], row["collection"]) for row in report["findings"]] == [("apply", "text")]


def test_objective_is_recomputed_inside_variable_trial_loop(tmp_path):
    (tmp_path / "optimizer.rs").write_text("""fn objective(values: &[u64], edges: &[u64]) -> u64 {
    values.iter().sum::<u64>() + edges.iter().sum::<u64>()
}
fn trials(values: &[u64], edges: &[u64], n: usize) {
    for _ in 0..n { let _ = objective(values, edges); }
}
fn bounded(values: &[u64], edges: &[u64]) {
    for _ in 0..4 { let _ = objective(values, edges); }
}
""")
    report = analyse(tmp_path, ["optimizer.rs"])
    assert {(row["symbol"],row["collection"]) for row in report["findings"]} == {
        ("trials","values"),("trials","edges")}


def test_only_changed_helper_still_reports_callback_in_tracked_context(tmp_path):
    (tmp_path / "event.rs").write_text("""struct Engine { cells: Vec<u32> }
impl Engine {
    fn on_event(&mut self, value: u32) {
        self.cells.push(value);
        self.recompute();
    }
}
""")
    (tmp_path / "helper.rs").write_text("""impl Engine {
    fn recompute(&mut self) { let _ = self.cells.iter().sum::<u32>(); }
}
""")
    subprocess.run(["git","init","-q",str(tmp_path)],check=True)
    subprocess.run(["git","-C",str(tmp_path),"add","."],check=True)
    result = subprocess.run([sys.executable,SCRIPT,"--context",str(tmp_path),"helper.rs"],
                            cwd=tmp_path,text=True,capture_output=True,check=True)
    finding, = json.loads(result.stdout)["findings"]
    assert Path(finding["file"]).name == "event.rs"
    assert {Path(p).name for p in finding["related_files"]} == {"event.rs","helper.rs"}
