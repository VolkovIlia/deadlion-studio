"""TRIZ distribution invariants; native lifecycle is tested separately."""
import json
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
PLUGIN = ROOT / "plugins/deadlion-triz"
SKILL = PLUGIN / "skills/triz-inventive-solver"
REFERENCES = {
    "ariz-algorithm.md", "bartini-lt-basis.md", "catastrophe-model.md",
    "contradiction-principles.md",
}
CYRILLIC = re.compile(r"[\u0400-\u052f\u1c80-\u1c8f\u2de0-\u2dff\ua640-\ua69f]")


def test_triz_manifests_are_versioned_and_standalone():
    market = json.loads((ROOT / ".claude-plugin/marketplace.json").read_text())
    entry, = [row for row in market["plugins"] if row["name"] == "deadlion-triz"]
    plugin = json.loads((PLUGIN / ".claude-plugin/plugin.json").read_text())
    package = json.loads((PLUGIN / "package.json").read_text())
    assert (ROOT / entry["source"]).resolve() == PLUGIN
    assert entry["name"] == plugin["name"] == package["name"] == "deadlion-triz"
    assert entry["version"] == plugin["version"] == package["version"]
    assert re.fullmatch(r"\d+\.\d+\.\d+", entry["version"])
    assert package["private"] is True and package["omp"] == {"extensions": []}
    for key in ("dependencies", "devDependencies", "optionalDependencies", "scripts"):
        assert not package.get(key), key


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
