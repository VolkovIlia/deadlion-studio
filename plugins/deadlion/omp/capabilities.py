"""Inspect analyzer locations without launching project-owned executables."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

NAMES = ("python3", "ruff", "ast-grep", "semgrep", "clangd", "clang-tidy", "infer",
         "cargo", "rust-analyzer", "cargo-clippy", "staticcheck", "gopls", "jdtls", "pmd",
         "kotlin-language-server", "kotlin-lsp", "pylsp", "detekt", "eslint", "typescript-language-server", "pyright-langserver",
         "perf", "memray", "heaptrack", "scalene", "valgrind", "jfr", "bwrap")

MAKEFILES = ("GNUmakefile", "makefile", "Makefile")  # GNU make search order
MANIFESTS = {"Cargo.toml", "package.json", "go.mod", "pyproject.toml", "pom.xml",
             "build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts", *MAKEFILES,
             "requirements.txt", "pytest.ini", "setup.cfg", "gradlew"}
LSP_CONFIG = {prefix + "lsp." + suffix for prefix in ("", ".") for suffix in ("json", "yml", "yaml")}
CONFIG = MANIFESTS | LSP_CONFIG | {"Cargo.lock", "go.sum", "package-lock.json", "pnpm-lock.yaml", "uv.lock",
                      "ruff.toml", ".ruff.toml", ".clang-tidy", "compile_commands.json",
                      "detekt.yml", "detekt.yaml", "tsconfig.json", ".eslintrc", ".gitattributes",
                      "gradle-wrapper.properties", "gradle.properties", ".gitignore"}
LANGUAGES = {".rs": "Rust", ".py": "Python", ".go": "Go", ".c": "C", ".cpp": "C++", ".cc": "C++",
             ".java": "Java", ".kt": "Kotlin", ".kts": "Kotlin", ".ts": "TypeScript",
             ".tsx": "TypeScript", ".js": "JavaScript", ".mjs": "JavaScript"}


def identity(path):
    stat = Path(path).stat()
    return [stat.st_dev, stat.st_ino, stat.st_size, stat.st_ctime_ns]


def inventory(venv, root=None):
    result = {}
    root = root or Path.cwd()
    for name in NAMES:
        path = shutil.which(name)
        local = [root / venv / "bin" / name, root / "node_modules/.bin" / name]
        candidates = [str(p) for p in local if p.is_file() and os.access(p, os.X_OK)]
        item = dict(status="installed" if path or candidates else "unavailable",
                    path=path, project={p: identity(p) for p in candidates})
        if path:
            item["identity"] = identity(path)
        result[name] = item
    return result


INTERPRETERS = {"python", "python3", "node", "bash", "sh", "ruby"}


def config_roots(root=None):
    root = Path(root or Path.cwd())
    folders = [root / name for name in (".", ".omp", ".pi", ".claude")]
    folders.extend(Path.home() / name for name in (".", ".omp/agent", ".pi/agent", ".claude"))
    if config := os.getenv("PI_CONFIG_DIR"):
        folders.extend((Path(config).absolute(), Path(config).absolute() / "agent"))
    if profile := os.getenv("PI_CODING_AGENT_DIR"):
        folders.append(Path(profile).absolute())
    configs = {folder / name for folder in folders for name in LSP_CONFIG}
    configs.update(root / name for name in ("compile_commands.json", "build/compile_commands.json"))
    return sorted(configs)


def config_inputs(root=None):
    inputs = {}
    for path in config_roots(root):
        if path.is_file():
            with path.open("rb") as handle:
                inputs[str(path)] = hashlib.file_digest(handle, "sha256").hexdigest()
    return inputs


def command_specs(policy, root):
    commands = [(policy.get("tests"), root), ((policy.get("profile") or {}).get("argv"), root)]
    commands.extend((step["argv"], root / step.get("cwd", ".")) for step in policy.get("checks", []))
    return [(argv, cwd) for argv, cwd in commands if argv]


def command_location(argv, cwd):
    command = shutil.which(str(cwd / argv[0])) if "/" in argv[0] else shutil.which(argv[0])
    return str(Path(command).absolute()) if command else None


def approved_commands(policy, root):
    return [{"command": argv[0], "cwd": str(cwd), "path": command_location(argv, cwd)}
            for argv, cwd in command_specs(policy, root)]


def command_paths(policy, root, include_executable=True):
    """Yield (path, protected) for every approved command, script and interpreter."""
    for check in policy.get("checks", []):
        if check.get("campaignCatalog"):
            for name in check["catalogInputs"]:
                yield root / name, True
    for argv, cwd in command_specs(policy, root):
        command = command_location(argv, cwd)
        for raw in argv[1:]:
            path = Path(raw)
            if path.is_absolute() and not path.is_relative_to(root) and path.is_file():
                yield path, True
        if len(argv) > 1 and Path(argv[0]).name in INTERPRETERS and not argv[1].startswith("-"):
            yield cwd / argv[1], True
        if command and include_executable:
            resolved = Path(command)
            yield resolved, not resolved.is_relative_to(root)


def approval_inputs(policy, root=None):
    root = Path(root or Path.cwd())
    inputs = {}
    for path, _protected in command_paths(policy, root):
        if path.is_file():
            inputs[str(path)] = identity(path)
    db = os.getenv("DL_COMPILE_COMMANDS")
    if db:
        inputs[db] = hashlib.sha256(Path(db).read_bytes()).hexdigest()
    inputs.update(config_inputs(root))
    for name in policy.get("verificationInputs", []):
        path = root / name
        if path.resolve() != path or not path.exists():
            raise ValueError(f"verification input unavailable or a symlink: {name}")
        files = sorted(path.rglob("*")) if path.is_dir() else [path]
        for item in files:
            if item.is_symlink():
                raise ValueError(f"symlink in verification inputs: {item}")
            if item.is_file():
                with item.open("rb") as handle:
                    inputs[str(item)] = hashlib.file_digest(handle, "sha256").hexdigest()
    return inputs


def protected_inputs(policy, root=None, include_executable=True):
    """Inputs whose change invalidates the approved evidence itself, not just its tools."""
    root = Path(root or Path.cwd())
    protected = {}
    for path, guarded in command_paths(policy, root, include_executable):
        if guarded and path.is_file():
            protected[str(path)] = identity(path)
    for name in policy.get("verificationInputs", []):
        path = root / name
        files = sorted(path.rglob("*")) if path.is_dir() else [path]
        for item in files:
            if item.is_file():
                protected[str(item)] = hashlib.sha256(item.read_bytes()).hexdigest()
    for name in policy.get("protectedPaths", []):
        path = root / name
        files = sorted(path.rglob("*")) if path.is_dir() else [path]
        for item in files:
            if item.is_file():
                protected[str(item)] = identity(item)
    return protected


def project_files():
    probe = subprocess.run(["git", "rev-parse", "--show-toplevel"], capture_output=True)
    if probe.returncode == 0:
        root = Path(os.fsdecode(probe.stdout).rstrip("\n")).resolve()
        status = subprocess.check_output(["git", "--no-optional-locks", "status", "--porcelain=v1", "-z"], cwd=root)
        paths = subprocess.check_output(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], cwd=root)
        return root, True, bool(status), sorted(set(map(os.fsdecode, filter(None, paths.split(b"\0")))))
    root = Path.cwd().resolve()
    names = []
    for folder, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if not d.startswith(".") and d not in {"node_modules", "target", "build", "__pycache__"}]
        names.extend(str((Path(folder) / file).relative_to(root)) for file in files)
    return root, False, False, sorted(names)


def test_command(root, paths, manifests):
    for name in MAKEFILES:
        recipe = root / name
        if not recipe.exists() and not recipe.is_symlink():
            continue
        if name not in manifests:
            return None  # An ignored, symlinked or oversized recipe is not fingerprinted.
        if any(row.startswith("test:") for row in recipe.read_text(errors="replace").splitlines()):
            return ["make", "test"]
        break
    if "Cargo.toml" in manifests:
        return ["cargo", "test", "--workspace", "--offline"]
    if "go.mod" in manifests:
        return ["go", "test", "-count=1", "-json", "./..."]
    if "package.json" in manifests and json.loads((root / "package.json").read_bytes()).get("scripts", {}).get("test"):
        return ["npm", "test"]
    if "gradlew" in manifests:
        return ["./gradlew", "--offline", "test"]
    if "pom.xml" in manifests:
        return ["mvn", "--offline", "test"]
    if any(Path(path).name.startswith("test_") and path.endswith(".py") for path in paths):
        return ["python3", "-m", "pytest", "-q"]


def discover():
    root, git, dirty, names = project_files()
    paths = [Path(name) for name in names]
    configs = [p for p in paths if p.name in CONFIG or p.parts[0] in {".omp", ".performance"} or
               p.name.startswith(("eslint.config.", ".eslintrc."))]
    approved = {}
    for path in configs:
        item = root / path
        if item.resolve() == item and item.is_file() and item.stat().st_size <= 4 << 20:
            with item.open("rb") as handle:
                approved[str(path)] = hashlib.file_digest(handle, "sha256").hexdigest()
    manifests = [p for p in approved if Path(p).name in MANIFESTS]
    suites = discover_tests(root, paths, manifests)
    tests = next((suite["argv"] for suite in suites if suite["cwd"] == "."), None)
    tools = [name for name, info in inventory(".venv", root).items() if info["status"] == "installed"]
    policy = {"trustProject": True, "native": True, "verificationInputs": list(approved)} if approved else {
        "trustProject": True, "native": True}
    if tests:
        policy["tests"] = tests
    fingerprint = hashlib.sha256(json.dumps([str(root), policy, approved, suites], sort_keys=True).encode()).hexdigest()
    return dict(root=str(root), git=git, dirty=dirty, manifests=manifests, tools=tools, policy=policy,
                languages=sorted({LANGUAGES[p.suffix] for p in paths if p.suffix in LANGUAGES}),
                components=sorted({str(Path(p).parent) for p in manifests}), fingerprint=fingerprint, suites=suites,
                benchmarks=[p for p in names if "benchmark" in p or "/benches/" in p][:40],
                contracts=[p for p in approved if p.startswith(".performance/") and p.endswith("/contract.json")],
                generated=[p for p in names if "generated" in p.split("/")][:40])


def discover_tests(root, paths, manifests):
    by_directory = {}
    python_tests = set()
    for name in manifests:
        path = Path(name)
        by_directory.setdefault(path.parent, []).append(path.name)
    directories = set(by_directory)
    directories.add(Path("."))
    for path in paths:
        if path.suffix == ".py" and path.name.startswith("test_"):
            python_tests.add(next((parent for parent in path.parents if parent in directories), Path(".")))
    suites = []
    for directory in sorted(directories):
        markers = by_directory.get(directory, [])
        command = test_command(root / directory, ["test_fixture.py"] if directory in python_tests else [], markers)
        if command:
            suites.append(dict(id=str(len(suites) + 1), argv=command, cwd=str(directory),
                               proposedScope=[str(directory)] if directory != Path(".") else [],
                               reason=", ".join(markers) or "Python test filenames"))
    return suites


def core_digest():
    core = Path(__file__).resolve().parents[1] / "skills"
    digest = hashlib.sha256()
    for parent in ("performance", "suckless-code"):
        for path in sorted((core / parent).rglob("*")):
            if path.is_file() and "__pycache__" not in path.parts:
                digest.update(str(path.relative_to(core)).encode() + b"\0" + path.read_bytes())
    return digest.hexdigest()


def integration_digest(core):
    digest = hashlib.sha256()
    digest.update(bytes.fromhex(core))
    for path in sorted(Path(__file__).resolve().parent.iterdir()):
        if path.is_file():
            digest.update(path.name.encode() + b"\0" + path.read_bytes())
    return digest.hexdigest()


def runtime_key(binary):
    # JSON numbers in the controller cannot round-trip inode or nanosecond timestamps.
    target = os.path.realpath(binary)
    return [binary, target, *(str(field) for field in identity(target))]


def runtime_version(previous_key):
    binary = shutil.which("omp")
    if not binary:
        return {"ompKey": None, "omp": None}
    binary = os.path.join(os.getcwd(), binary)
    key = runtime_key(binary)
    if key == previous_key:
        return {"ompKey": key}
    probe = subprocess.run([binary, "--version"], stdout=subprocess.PIPE, text=True, check=True)
    version = probe.stdout.strip()
    if not version or runtime_key(binary) != key:
        raise ValueError("omp --version empty or executable changed during probe")
    return {"ompKey": key, "omp": version}


if __name__ == "__main__":
    if sys.argv[1:] == ["--discover"]:
        print(json.dumps(discover()))
        sys.exit(0)
    if sys.argv[1:] == ["--integration"]:
        print(integration_digest(core_digest()))
        sys.exit(0)
    core = core_digest()
    policy = json.loads(sys.argv[1]) if len(sys.argv) > 1 else {}
    runtime = runtime_version(json.loads(sys.argv[2]) if len(sys.argv) > 2 else None)
    print(json.dumps(dict(core=core, integration=integration_digest(core), inputs=approval_inputs(policy),
                          configs=sorted(config_inputs()), protected=sorted(protected_inputs(policy)),
                          approvedCommands=approved_commands(policy, Path.cwd()),
                          protectedArtifacts=sorted(protected_inputs(policy, include_executable=False)),
                          tools=inventory(policy.get("projectVenv", ".venv")),
                          **runtime)))
