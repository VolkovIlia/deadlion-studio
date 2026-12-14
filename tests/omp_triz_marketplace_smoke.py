"""Native OMP discovery, resource reads and lifecycle of standalone TRIZ."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
PLUGIN = ROOT / "plugins/deadlion-triz"
ID = "deadlion-triz@deadlion-studio"
CORE = "deadlion-triz-core"
SKILLS = {CORE, "deadlion-triz-probe", "deadlion-triz-healthcheck",
          "deadlion-triz-solver", "triz-inventive-solver"}
MANIFESTS = ("plugin.json", ".codex-plugin/plugin.json",
             ".claude-plugin/plugin.json", "package.json")


def files(root):
    return sorted(path for path in root.rglob("*") if path.is_file()
                  and "__pycache__" not in path.parts and path.suffix not in (".pyc", ".pyo"))


class Installation:
    def __init__(self, root):
        self.root, self.profile = root, root / "profile"
        self.project, self.other = root / "project", root / "other"
        home, self.catalog = root / "home", root / "marketplace"
        for directory in (home, self.profile, self.project, self.other):
            directory.mkdir()
        for directory in (self.project, self.other):
            subprocess.run(["git", "init", "-q", str(directory)], check=True)
        self.config = self.profile / "config.yml"
        self.config.write_text("startup:\n  setupWizard: false\n")
        self.env = {k: v for k, v in os.environ.items()
                    if not k.startswith(("DL_", "PI_", "OMP_", "XDG_"))}
        self.env.update(HOME=str(home), PI_CONFIG_DIR=".omp", PI_CODING_AGENT_DIR=str(self.profile),
                        XDG_STATE_HOME=str(root / "state"), XDG_CONFIG_HOME=str(root / "config"),
                        XDG_CACHE_HOME=str(root / "cache"), XDG_DATA_HOME=str(root / "data"))
        self.plugin = self.catalog / "plugins/deadlion-triz"
        shutil.copytree(PLUGIN, self.plugin, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
        self.market_path = self.catalog / ".claude-plugin/marketplace.json"
        self.market_path.parent.mkdir(parents=True)
        self.market = json.loads((ROOT / ".claude-plugin/marketplace.json").read_text())
        self.entry, = [row for row in self.market["plugins"] if row["name"] == "deadlion-triz"]
        self.market["plugins"] = [self.entry]
        self.market_path.write_text(json.dumps(self.market))

    def omp(self, *args, cwd=None):
        result = subprocess.run(["omp", *args], cwd=cwd or self.project, env=self.env,
                                capture_output=True, text=True, timeout=30, check=False)
        assert result.returncode == 0, (args, result.returncode, result.stdout, result.stderr)
        return result.stdout

    def skills(self, cwd=None):
        result = json.loads(self.omp("skill", "list", "--json", cwd=cwd))
        assert not result.get("warnings"), result.get("warnings")
        return [row for row in result["skills"] if row["name"] in SKILLS]

    def assert_skills(self, path, manual=False, cwd=None):
        rows = self.skills(cwd)
        assert {row["name"] for row in rows} == SKILLS and len(rows) == len(SKILLS), rows
        for row in rows:
            assert row["hide"] is (manual and row["name"] != CORE), row
            expected = path / "skills" / row["name"] / "SKILL.md"
            assert Path(row["filePath"]).resolve() == expected.resolve(), row
            assert row["description"].strip(), row

    def installed(self, scope, version):
        rows = json.loads(self.omp("plugin", "list", "--json"))["marketplace"]
        row, = rows
        record, = row["entries"]
        assert row["id"] == ID and record["scope"] == scope, rows
        assert record["version"] == version, record
        path = Path(record["installPath"]).resolve()
        assert path.is_relative_to(self.root) and path != self.plugin.resolve(), path
        for source in files(self.plugin):
            target = path / source.relative_to(self.plugin)
            assert target.is_file() and target.read_bytes() == source.read_bytes(), target
        self.assert_skills(path)
        return path

    def read_skill(self, source):
        relative = source.relative_to(self.plugin / "skills")
        name, tail = relative.parts[0], Path(*relative.parts[1:])
        uri = "skill://" + name + ("" if tail == Path("SKILL.md") else "/" + tail.as_posix())
        expected = source.read_text(encoding="utf-8")
        # The CLI adds a final newline when the raw resource does not have one.
        expected += "" if expected.endswith("\n") else "\n"
        actual = self.omp("read", uri + ":raw")
        assert actual == expected, (uri, actual[:400], expected[:400])

    def read_packaged_skills(self):
        for source in files(self.plugin / "skills"):
            self.read_skill(source)

    def manual_visibility(self, path):
        original = self.config.read_text()
        assert not any(line.startswith("skills:") for line in original.splitlines()), original
        settings = "\nskills:\n  manualSkills:\n"
        settings += "".join("    - " + name + "\n" for name in sorted(SKILLS - {CORE}))
        self.config.write_text(original + settings)
        try:
            self.assert_skills(path, manual=True)
            for name in SKILLS:
                self.read_skill(self.plugin / "skills" / name / "SKILL.md")
        finally:
            self.config.write_text(original)
        self.assert_skills(path)

    def upgrade_fixture(self):
        major, minor, patch = map(int, self.entry["version"].split("."))
        version = f"{major}.{minor}.{patch+1}"
        for name in MANIFESTS:
            path = self.plugin / name
            manifest = json.loads(path.read_text())
            path.write_text(json.dumps({**manifest, "version": version}))
        self.entry["version"] = version
        self.market_path.write_text(json.dumps(self.market))
        for relative in (f"{CORE}/SKILL.md", "deadlion-triz-probe/references/probe.txt",
                         "triz-inventive-solver/references/ariz-algorithm.md"):
            with (self.plugin / "skills" / relative).open("a") as stream:
                stream.write("\nUpgrade fixture: installed resource content changed.\n")
        return version


def smoke(root):
    test = Installation(root)
    version = test.entry["version"]
    test.omp("plugin", "marketplace", "add", str(test.catalog))
    assert not test.skills() and not test.skills(test.other)
    test.omp("plugin", "install", "--scope", "user", ID)
    path = test.installed("user", version)
    test.assert_skills(path, cwd=test.other)
    test.read_packaged_skills()
    test.manual_visibility(path)
    test.omp("plugin", "uninstall", "--scope", "user", ID)
    assert not test.skills() and not test.skills(test.other)

    test.omp("plugin", "install", "--scope", "project", ID)
    old = test.installed("project", version)
    assert not test.skills(test.other), "project-only plugin leaked into another workspace"
    next_version = test.upgrade_fixture()
    test.omp("plugin", "marketplace", "update", "deadlion-studio")
    test.omp("plugin", "upgrade", "--scope", "project", ID)
    assert test.installed("project", next_version) != old
    test.read_packaged_skills()
    assert not test.skills(test.other)
    test.omp("plugin", "uninstall", "--scope", "project", ID)
    assert not test.skills() and not test.skills(test.other)

    test.omp("plugin", "link", str(test.plugin))
    test.assert_skills(test.plugin)
    test.read_skill(test.plugin / "skills" / CORE / "SKILL.md")
    test.omp("plugin", "uninstall", "deadlion-triz")
    assert not test.skills()
    print("PASSED native TRIZ install, five-skill discovery, resource reads, manual visibility, "
          "scope, upgrade, uninstall and link", flush=True)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="deadlion-triz-marketplace-") as directory:
        smoke(Path(directory))
