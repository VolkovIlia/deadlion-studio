"""Exercise stateful/loss-sensitive invariant fixtures and gate evidence binding."""
import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "tests/fixtures/invariants"
RUSTC = shutil.which("rustc")
NODE = shutil.which("node")

CASES = ["retry_phase_index", "terminal_state", "loss_resync", "persistence_revision", "queue_occupancy"]


def compile_and_run(source: Path, tmp_path: Path) -> subprocess.CompletedProcess:
    binary = tmp_path / (source.stem + ".bin")
    subprocess.run([RUSTC, "--test", "--edition", "2021", "-o", str(binary), str(source)],
                   check=True, capture_output=True, text=True)
    return subprocess.run([str(binary)], capture_output=True, text=True)


@pytest.mark.skipif(not RUSTC, reason="rustc required")
@pytest.mark.parametrize("name", CASES)
def test_invariant_fixture_fails_defective_and_passes_corrected(name, tmp_path):
    corrected = compile_and_run(FIXTURES / f"{name}.rs", tmp_path)
    assert corrected.returncode == 0, corrected.stdout + corrected.stderr
    defective = compile_and_run(FIXTURES / f"{name}_defective.rs", tmp_path)
    assert defective.returncode != 0, "the defective variant must fail"


@pytest.mark.skipif(not NODE, reason="node required")
def test_positive_only_test_cannot_clear_invariant_requirement(tmp_path):
    script = tmp_path / "check.mjs"
    script.write_text(
        'import { invariantRequirement, bindInvariantEvidence } from ' +
        json.dumps(str(ROOT / "plugins/deadlion/omp/gate.mjs")) + ';\n'
        'const risk = [{ path: "src/engine.rs", classes: ["state machine"], obligations: ["terminal_state_absorption"] }];\n'
        'if (!invariantRequirement(risk, [])) throw new Error("empty evidence must be required");\n'
        'const positive = { status: "PASS", coverage: { type: "functional", paths: ["src/engine.rs"], invariants: [] } };\n'
        'if (!invariantRequirement(risk, [positive])) throw new Error("positive-only test cleared the requirement");\n'
        'const unrelated = { status: "PASS", coverage: { type: "functional", paths: ["src/engine.rs"], invariants: ["queue_occupancy"], obligations: { queue_occupancy: "queue_occupancy" }, execution: { passedNames: ["queue_occupancy"] } } };\n'
        'if (!invariantRequirement(risk, [unrelated])) throw new Error("an unrelated obligation cleared the risk");\n'
        'const bound = { status: "PASS", coverage: { type: "functional", paths: ["src/engine.rs"], invariants: ["terminal_state_is_absorbing"], obligations: { terminal_state_absorption: "terminal_state_is_absorbing" }, execution: { passedNames: ["terminal_state_is_absorbing"] } } };\n'
        'if (invariantRequirement(risk, [bound]) !== undefined) throw new Error("invariant evidence was rejected");\n'
        'const step = { type: "invariant", scope: ["src/engine.rs"], argv: ["cargo", "test"], invariants: ["terminal_state_is_absorbing"], obligations: { terminal_state_absorption: "terminal_state_is_absorbing" } };\n'
        'const observed = { status: "PASS" };\n'
        'bindInvariantEvidence(observed, step, { passed: 1, incomplete: false, passedNames: ["terminal_state_is_absorbing"] });\n'
        'if (observed.status !== "PASS") throw new Error("a passing invariant run was rejected");\n'
        'const missing = { status: "PASS" };\n'
        'bindInvariantEvidence(missing, step, { passed: 3, incomplete: false, passedNames: ["tests::happy_path"] });\n'
        'if (missing.status !== "NOT VERIFIED") throw new Error("a positive-only run passed an invariant check");\n'
        'console.log("ok");\n'
    )
    result = subprocess.run([NODE, str(script)], capture_output=True, text=True)
    assert result.returncode == 0, result.stdout + result.stderr
    assert result.stdout.strip() == "ok"
