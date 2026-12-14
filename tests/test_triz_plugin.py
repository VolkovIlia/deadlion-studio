"""TRIZ distribution invariants; native lifecycle is tested separately."""
import json
from pathlib import Path
import re
import subprocess
import sys

from test_plugin_layout import parse_frontmatter, split_frontmatter

ROOT = Path(__file__).resolve().parents[1]
PLUGIN = ROOT / "plugins/deadlion-triz"
SKILL = PLUGIN / "skills/triz-inventive-solver"
CORE = "deadlion-triz-core"
SKILLS = {CORE, "deadlion-triz-healthcheck", "deadlion-triz-probe",
          "deadlion-triz-solver", "triz-inventive-solver"}
HEALTH = PLUGIN / "skills/deadlion-triz-healthcheck"
MANIFESTS = ("plugin.json", ".codex-plugin/plugin.json",
             ".claude-plugin/plugin.json", "package.json")
REFERENCES = {
    "ariz-algorithm.md", "bartini-lt-basis.md", "catastrophe-model.md",
    "contradiction-principles.md",
}
CYRILLIC = re.compile(r"[\u0400-\u052f\u1c80-\u1c8f\u2de0-\u2dff\ua640-\ua69f]")


def test_triz_manifests_are_versioned_and_standalone():
    market = json.loads((ROOT / ".claude-plugin/marketplace.json").read_text())
    entry, = [row for row in market["plugins"] if row["name"] == "deadlion-triz"]
    manifests = [json.loads((PLUGIN / name).read_text()) for name in MANIFESTS]
    package = json.loads((PLUGIN / "package.json").read_text())
    assert (ROOT / entry["source"]).resolve() == PLUGIN
    assert {row["name"] for row in [entry, *manifests]} == {"deadlion-triz"}
    assert {row["version"] for row in [entry, *manifests]} == {entry["version"]}
    assert re.fullmatch(r"\d+\.\d+\.\d+", entry["version"])
    assert manifests[0]["$schema"] == "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"
    assert package["private"] is True and package["omp"] == {"extensions": []}
    for key in ("dependencies", "devDependencies", "optionalDependencies", "scripts"):
        assert not package.get(key), key


def test_triz_all_runtime_resources_are_distributed_with_current_identity():
    contract = json.loads((HEALTH / "references/diagnostic-contract.json").read_text())
    version = json.loads((PLUGIN / "plugin.json").read_text())["version"]
    assert contract["expected_version"] == version
    assert set(contract["skill_roots"].values()) == SKILLS
    assert {path.parent.name for path in PLUGIN.glob("skills/*/SKILL.md")} == SKILLS
    for relative in contract["required_source_files"]:
        path = (PLUGIN / relative).resolve()
        assert path.is_relative_to(PLUGIN) and path.is_file(), relative
    for name, spec in contract["runtime_checks"].items():
        assert spec["skill"] in SKILLS, name
        root = PLUGIN / "skills" / spec["skill"]
        path = (root / spec.get("relative_path", "SKILL.md")).resolve()
        assert path.is_relative_to(root) and path.is_file(), name
        content = path.read_text(encoding="utf-8")
        assert content.strip(), name
        if "marker" in spec:
            assert spec["marker"] in content, name


def test_triz_frontmatter_is_accepted_by_native_omp_and_openai_policy_is_explicit():
    # Native Agent Plugins rejects unknown keys; legacy hide flags would remove a skill.
    allowed = {"name", "description", "license", "allowed-tools", "metadata", "compatibility"}
    for name in SKILLS:
        root = PLUGIN / "skills" / name
        head, _ = split_frontmatter((root / "SKILL.md").read_text())
        metadata = parse_frontmatter(head)
        assert set(metadata) <= allowed, (name, metadata)
        assert metadata["name"] == name
        policy = (root / "agents/openai.yaml").read_text()
        implicit, = re.findall(r"(?m)^\s+allow_implicit_invocation:\s*(true|false)\s*$", policy)
        assert (implicit == "true") == (name == CORE), name


def test_packaged_diagnostic_regressions():
    result = subprocess.run(
        [sys.executable, "-B", str(HEALTH / "scripts/test_diagnose.py")],
        capture_output=True, text=True, timeout=30, check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr


def test_triz_complete_english_materials_and_packaged_references():
    paths = [path for path in PLUGIN.rglob("*") if path.is_file()]
    assert paths
    for path in paths:
        if path.suffix in (".md", ".json"):
            assert not CYRILLIC.search(path.read_text(encoding="utf-8")), path
    references = {path.name for path in (SKILL / "references").glob("*.md")}
    assert references == REFERENCES
    body = (SKILL / "SKILL.md").read_text(encoding="utf-8")
    links = set(re.findall(r"\]\(references/([^\)]+)\)", body))
    assert links == REFERENCES
    for name in links:
        assert (SKILL / "references" / name).is_file()
    assert "AC → TC → PC → IFR → solution" in body


def test_complete_classical_parameter_and_principle_lists():
    text = (SKILL / "references/contradiction-principles.md").read_text()
    parameters = text.split("The 39 classical parameters are:", 1)[1].split(
        "**How to use the principles", 1)[0]
    principles = text.split("## Altshuller's 40 inventive principles", 1)[1].split(
        "## Terminology", 1)[0]
    assert re.findall(r"^(\d+)\. ", parameters, re.M) == list(map(str, range(1, 40)))
    assert re.findall(r"^(\d+)\. ", principles, re.M) == list(map(str, range(1, 41)))


def test_cusp_reference_sign_and_fold_are_consistent():
    text = (SKILL / "references/catastrophe-model.md").read_text()
    assert "λ > 0 gives one stable well" in text
    assert "λ < 0 and |μ| < sqrt(-4 λ^3/27)" in text
    assert "dE/dx = x^3 + λ x + μ = 0" in text
    assert "d²E/dx² = 3x^2 + λ" in text
