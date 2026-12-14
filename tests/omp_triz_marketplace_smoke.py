"""Native OMP installation and lifecycle of the standalone TRIZ plugin."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
PLUGIN = ROOT / "plugins/deadlion-triz"
ID = "deadlion-triz@deadlion-studio"
SKILL = "triz-inventive-solver"
SKILL_PATH = Path("skills") / SKILL / "SKILL.md"


def smoke(root):
    home = root / "home"
    profile = root / "profile"
    project = root / "project"
    other = root / "other"
    catalog = root / "marketplace"
    for directory in (home, profile, project, other):
        directory.mkdir()
    for directory in (project, other):
        subprocess.run(["git", "init", "-q", str(directory)], check=True)
    (profile / "config.yml").write_text("startup:\n  setupWizard: false\n")
    env = {k: v for k, v in os.environ.items() if not k.startswith(("DL_", "PI_", "OMP_", "XDG_"))}
    env.update(HOME=str(home), PI_CONFIG_DIR=".omp", PI_CODING_AGENT_DIR=str(profile),
               XDG_STATE_HOME=str(root / "state"), XDG_CONFIG_HOME=str(root / "config"),
               XDG_CACHE_HOME=str(root / "cache"), XDG_DATA_HOME=str(root / "data"))
    market_path = catalog / ".claude-plugin/marketplace.json"
    market_path.parent.mkdir(parents=True)
    plugin = catalog / "plugins/deadlion-triz"
    shutil.copytree(PLUGIN, plugin)
    market = json.loads((ROOT / ".claude-plugin/marketplace.json").read_text())
    entry, = [row for row in market["plugins"] if row["name"] == "deadlion-triz"]
    # Use the real Marketplace entry and isolate this plugin from core.
    market["plugins"] = [entry]
    market_path.write_text(json.dumps(market))
    version = entry["version"]

    def omp(*args, cwd=project):
        result = subprocess.run(["omp", *args], cwd=cwd, env=env,
                                capture_output=True, text=True, timeout=30)
        assert result.returncode == 0, (args, result.returncode, result.stdout, result.stderr)
        return result.stdout

    def skills(cwd=project):
        rows = json.loads(omp("skill", "list", "--json", cwd=cwd))["skills"]
        return [row for row in rows if row["name"] == SKILL]

    def installed(scope, expected_version):
        rows = json.loads(omp("plugin", "list", "--json"))["marketplace"]
        row, = rows
        record, = row["entries"]
        assert row["id"] == ID and record["scope"] == scope, rows
        assert record["version"] == expected_version, record
        path = Path(record["installPath"]).resolve()
        assert path.is_relative_to(root) and path != plugin.resolve(), path
        expected = [plugin / ".claude-plugin/plugin.json", plugin / "package.json",
                    plugin / SKILL_PATH]
        expected.extend((plugin / SKILL_PATH.parent / "references").glob("*.md"))
        assert len(expected) == 7, expected
        for source in expected:
            target = path / source.relative_to(plugin)
            assert target.is_file() and target.read_bytes() == source.read_bytes(), target
        skill, = skills()
        assert not skill["hide"], skill
        assert Path(skill["filePath"]).resolve() == (path / SKILL_PATH).resolve(), skill
        assert "TRIZ" in skill["description"], skill
        return path

    omp("plugin", "marketplace", "add", str(catalog))
    assert not skills() and not skills(other)
    omp("plugin", "install", "--scope", "user", ID)
    installed("user", version)
    assert len(skills(other)) == 1
    omp("plugin", "uninstall", "--scope", "user", ID)
    assert not skills() and not skills(other)

    omp("plugin", "install", "--scope", "project", ID)
    old = installed("project", version)
    assert not skills(other), "project-only plugin leaked into another workspace"

    major, minor, patch = map(int, version.split("."))
    next_version = f"{major}.{minor}.{patch+1}"
    for path in (plugin / ".claude-plugin/plugin.json", plugin / "package.json"):
        manifest = json.loads(path.read_text())
        manifest["version"] = next_version
        path.write_text(json.dumps(manifest))
    entry["version"] = next_version
    market_path.write_text(json.dumps(market))
    # Prove that updated reference bytes, not only the version, reach OMP.
    ref = plugin / SKILL_PATH.parent / "references/ariz-algorithm.md"
    with ref.open("a") as stream:
        stream.write("\nUpgrade fixture: reference content changed.\n")
    omp("plugin", "marketplace", "update", "deadlion-studio")
    omp("plugin", "upgrade", "--scope", "project", ID)
    assert installed("project", next_version) != old
    assert not skills(other)
    omp("plugin", "uninstall", "--scope", "project", ID)
    assert not skills() and not skills(other)

    omp("plugin", "link", str(plugin))
    skill, = skills()
    assert Path(skill["filePath"]).resolve() == (plugin / SKILL_PATH).resolve(), skill
    omp("plugin", "uninstall", "deadlion-triz")
    assert not skills()
    print("PASSED native TRIZ Marketplace install, discovery, scope, upgrade, uninstall and link", flush=True)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="deadlion-triz-marketplace-") as directory:
        smoke(Path(directory))
