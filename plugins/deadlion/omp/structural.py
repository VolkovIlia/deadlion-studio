"""Collect existing Suckless measures for a refactoring baseline or checkpoint."""
import argparse
import ast
from contextlib import nullcontext
import hashlib
import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import pwd
import re
import site
import stat
import subprocess
import sys
import tempfile
import time


SHELL_BYTES = 64 << 10
SHELL_RENDER_BYTES = 256 << 10
SHELL_PARSE_LIMIT = 128
SHELL_PARSE_SECONDS = 2.0  # Cumulative for a live or frozen measurement.
SHELL_HEADER = re.compile(rb"#![ \t]*(?:/(?:usr/)?bin/|/usr/bin/env[ \t]+)(?:ba)?sh[ \t]*(?:\n|\Z)")
SHELL_PREAMBLE = re.compile(rb"(?:[ \t]*(?:#[^\n]*)?\n)*")
SHELL_DECLARATION = re.compile(rb"function(?![A-Za-z0-9_])|\(\s*[)#]")
SHELL_FUNCTIONS_UNKNOWN = "Possible shell function declaration; function sizes unavailable"
SHELL_FUNCTION_HEADER = re.compile(rb"(?:function[ \t]+([A-Za-z_][A-Za-z0-9_]*)\b|([A-Za-z_][A-Za-z0-9_]*)\s*\()")
SHELL_QUERY = """id: function
language: Bash
rule: {kind: function_definition}
severity: hint
message: Bash function
---
id: parse-error
language: Bash
rule: {kind: ERROR}
severity: hint
message: Bash parse error
"""


def load_budget():
    path = Path(__file__).resolve().parents[1] / "skills/suckless-code/scripts/dl-budget"
    loader = importlib.machinery.SourceFileLoader("dl_budget", str(path))
    spec = importlib.util.spec_from_loader("dl_budget", loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


def ast_identity(node):
    return ast.dump(node, include_attributes=False)


def symbols(body, parents=()):
    for node in body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            qualified = (*parents, node.name)
            if not isinstance(node, ast.ClassDef):
                yield node, ".".join(qualified)
            yield from symbols(node.body, qualified)
        else:
            yield from symbols(list(ast.iter_child_nodes(node)), parents)


def fingerprint(text):
    return hashlib.sha256(text.encode()).hexdigest()


def python_functions(size, text, lines):
    try:
        tree = ast.parse(text, type_comments=True)
    except SyntaxError:
        return [], "invalid Python syntax"
    records = []
    for node, name in symbols(tree.body):
        signature = ast_identity(node.args) + repr([ast_identity(d) for d in node.decorator_list])
        body = [ast_identity(item) for item in node.body]
        records.append(dict(name=name, key=name + ":" + fingerprint(signature),
                            fingerprint=fingerprint(repr([type(node).__name__, signature, body, ast_identity(node.returns) if node.returns else None])),
                            lines=size.count_function_lines(node, lines)))
    return records, None


def package_directories():
    # Before Python 3.14, -S leaves sys.prefix pointing at the base installation.
    prefix = Path(sys.executable).parent.parent
    if (prefix / "pyvenv.cfg").is_file():
        yield site.getsitepackages([str(prefix)])
    yield site.getsitepackages([sys.base_prefix, sys.base_exec_prefix])
    if os.getuid() != os.geteuid() or os.getgid() != os.getegid():
        return
    try:
        home = Path(pwd.getpwuid(os.getuid()).pw_dir)
    except KeyError:
        return
    if not home.is_absolute():
        return
    userbase = home / ".local"
    if sys.platform == "darwin" and sys._framework:
        userbase = home / "Library" / sys._framework / f"{sys.version_info.major}.{sys.version_info.minor}"
    # site.getusersitepackages() consults PYTHONUSERBASE and HOME even under -I.
    yield [site._get_path(str(userbase))]


class InstalledModules(importlib.machinery.PathFinder):
    """Even a module symlink in an installation must not lead into the checkout."""

    def __init__(self, root):
        self.root = root

    def find_spec(self, fullname, path=None, target=None):
        spec = super().find_spec(fullname, path, target)
        if spec and spec.origin and Path(spec.origin).resolve().is_relative_to(self.root):
            raise ImportError(f"refusing checkout module: {fullname}")
        return spec


def discover_lizard(root):
    for directories in package_directories():
        for directory in directories:
            path = Path(directory).resolve()
            if path.is_dir() and not path.is_relative_to(root) and str(path) not in sys.path:
                # Unlike site.addsitedir(), this never processes .pth files.
                sys.path.append(str(path))
        if importlib.machinery.PathFinder.find_spec("lizard") is not None:
            break
    else:
        return None
    sys.meta_path[sys.meta_path.index(importlib.machinery.PathFinder)] = InstalledModules(root)
    # Lizard itself inserts the directory of argv[0] into sys.path on import.
    entry = sys.argv[0]
    sys.argv[0] = ""
    try:
        import lizard
    except (ImportError, SystemExit):
        return None
    finally:
        sys.argv[0] = entry
    return lizard


def shell_syntax(raw, timeout, backticks):
    argv = ["/usr/bin/bash", "--noprofile", "--norc"]
    # Bash defers parsing legacy substitutions. Its non-executing printer drops
    # real comments but retains backticks inside an active command or quote.
    if backticks:
        argv = ["/usr/bin/prlimit", f"--fsize={SHELL_RENDER_BYTES}", "--", *argv, "--pretty-print"]
    output = tempfile.TemporaryFile(dir="/var/tmp") if backticks else nullcontext(subprocess.DEVNULL)
    with output as out:
        result = subprocess.run([*argv, "-n"], input=raw, cwd="/", env={}, stdout=out,
                                stderr=subprocess.PIPE, timeout=timeout)
        if result.returncode or result.stderr:
            return "Shell syntax check failed"
        if backticks:
            if out.tell() >= SHELL_RENDER_BYTES:
                return "Shell syntax proof output limit exceeded"
            out.seek(0)
            if b"`" in out.read():
                return "Legacy backtick substitution is not fully parsed by bash -n"
    return None


def bash_functions(raw, parser, timeout):
    with tempfile.TemporaryFile(dir="/var/tmp") as output:
        result = subprocess.run(
            ["/usr/bin/prlimit", f"--fsize={SHELL_RENDER_BYTES}", "--",
             str(parser), "scan", "--stdin", "--inline-rules", SHELL_QUERY, "--json=compact"],
            input=raw, cwd="/", env={}, stdout=output, stderr=subprocess.PIPE, timeout=timeout,
        )
        if result.returncode or result.stderr or output.tell() >= SHELL_RENDER_BYTES:
            raise ValueError("Bash function parser did not produce bounded measurements")
        output.seek(0)
        rows = json.load(output)
    if not rows or any(row["ruleId"] != "function" for row in rows):
        raise ValueError("Bash function parser could not account for the declarations")
    functions = []
    for row in rows:
        offset = row["range"]["byteOffset"]
        start, end = offset["start"], offset["end"]
        if not 0 <= start < end <= len(raw) or raw[start:end] != row["text"].encode():
            raise ValueError("Bash function range does not match source bytes")
        source = raw[start:end].replace(b"\\\n", b"")
        header = SHELL_FUNCTION_HEADER.match(source)
        if not header:
            raise ValueError("Unsupported Bash function name or declaration")
        name = next(group for group in header.groups() if group).decode("ascii")
        text = row["text"]
        lines = sum(bool(line.strip()) and not line.lstrip().startswith("#") for line in text.splitlines())
        functions.append(dict(name=name,key=name,lines=lines,fingerprint=fingerprint(text)))
    return functions


class ShellProof:
    """Measure static declarations or retain an explicit inability to measure."""

    def __init__(self, parser=None):
        self.parser = parser
        self.observed = {}
        self.seconds = SHELL_PARSE_SECONDS

    def measure(self, raw):
        if len(raw) > SHELL_BYTES or b"\0" in raw:
            return [], "Shell source exceeds the syntax proof limits"
        # Only the initial comment/blank lines are unconditionally trivia. Later
        # lines starting with '#' can close a multiline quote and define a function.
        body = raw[SHELL_PREAMBLE.match(raw).end():].replace(b"\\\n", b"")
        has_declaration = SHELL_DECLARATION.search(body)
        if has_declaration and self.parser is None:
            return [], SHELL_FUNCTIONS_UNKNOWN
        key = hashlib.sha256(raw).digest()
        if key in self.observed:
            return self.observed[key]
        if len(self.observed) >= SHELL_PARSE_LIMIT or self.seconds <= 0:
            return [], "Shell syntax proof budget exhausted"
        start = time.monotonic()
        functions = []
        try:
            issue = shell_syntax(raw, min(1.0, self.seconds), b"`" in body)
            if not issue and has_declaration:
                remaining = self.seconds - (time.monotonic() - start)
                if remaining <= 0:
                    raise ValueError("Bash syntax proof budget exhausted")
                functions = bash_functions(raw, self.parser, min(1.0, remaining))
        except (OSError, subprocess.TimeoutExpired):
            issue = "Shell syntax checker unavailable or timed out"
        except (ValueError, TypeError, KeyError) as error:
            issue = str(error)
        self.seconds -= time.monotonic() - start
        self.observed[key] = functions, issue
        return functions, issue


def shell_script(path, raw):
    if path.suffix.lower() not in {"", ".sh"}:
        return False
    if raw.startswith(b"#!"):
        return SHELL_HEADER.match(raw) is not None
    return path.suffix.lower() == ".sh"


def function_sizes(size, path, text, lines, python, lizard, raw, shell):
    if python:
        return python_functions(size, text, lines)
    if shell_script(path, raw):
        return shell.measure(raw)
    if lizard is None or not lizard.get_reader_for(str(path)):
        return [], "Lizard unavailable" if lizard is None else "No Lizard reader for this language"
    result = lizard.analyze_file.analyze_source_code(str(path), text)
    return [dict(name=item.long_name, key=item.long_name, lines=item.nloc,
                 fingerprint=fingerprint("".join(lines[item.start_line - 1:item.end_line])))
            for item in result.function_list], None


def file_record(size, path, raw, lizard, shell):
    # Match dl-budget.read_text: replace invalid UTF-8, do not translate CRLF.
    text = raw.decode("utf-8", errors="replace")
    lines = text.splitlines(keepends=True)
    ext = os.path.splitext(path)[1].lower()
    python = ext == ".py"
    if not ext:
        first = raw[:64].split(b"\n", 1)[0]
        python = first.startswith(b"#!") and b"python" in first
    functions, issue = function_sizes(size, path, text, lines, python, lizard, raw, shell)
    return dict(lines=len(lines), functions=functions, issue=issue,
                language=path.suffix or "script", fingerprint=fingerprint(text)), lines


def structures(root, names, budget, lizard, changed, bash_parser=None):
    size = budget.dl
    shell = ShellProof(bash_parser)
    files, projects = {}, {}
    components = {"."}
    for name in names:
        path = Path(name)
        if path.name in {".budget", *budget.MANIFESTS}:
            components.add(str(path.parent))
    totals = dict.fromkeys(components, 0)
    for name in names:
        path = root / name
        if not path.is_file() or path.resolve() != path or not size.is_source(path):
            continue
        if changed is None or name in changed:
            files[name], lines = file_record(size, path, path.read_bytes(), lizard, shell)
            markers = budget.comment_markers(path)
            sloc = sum(bool(line) and not line.startswith(markers) for line in map(str.strip, lines))
        else:
            sloc = budget.count_sloc(path)
        for ancestor in Path(name).parents:
            key = str(ancestor)
            if key in totals and not budget.is_test(root / ancestor, path):
                totals[key] += sloc
    for component in sorted(components):
        directory = root / component
        limits = budget.read_budget(directory)
        projects[component] = dict(sloc=totals[component], deps=budget.project_deps(directory), limits=limits)
    return dict(files=files, projects=projects, sloc=totals["."],
                maxFile=size.limit("DL_MAX_FILE"), maxFunction=size.limit("DL_MAX_FUNC"),
                lizard=lizard is not None, lizardVersion=getattr(lizard, "version", None))


def read_blob(path):
    if not path.is_absolute() or ".." in path.parts:
        raise ValueError(f"invalid frozen blob path: {path}")
    flags = os.O_RDONLY | os.O_NOFOLLOW
    parent = os.open(path.anchor, flags | os.O_DIRECTORY)
    try:
        for part in path.parts[1:-1]:
            child = os.open(part, flags | os.O_DIRECTORY, dir_fd=parent)
            os.close(parent)
            parent = child
        fd = os.open(path.name, flags | os.O_NONBLOCK, dir_fd=parent)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode):
                raise ValueError(f"not a regular frozen blob: {path}")
            if info.st_size > 64 << 20:
                raise ValueError(f"frozen blob exceeds checkpoint byte limit: {path}")
            with os.fdopen(fd, "rb", closefd=False) as stream:
                raw = stream.read(info.st_size + 1)
                if len(raw) != info.st_size:
                    raise ValueError(f"frozen blob changed size: {path}")
                return raw
        finally:
            os.close(fd)
    except OSError as err:
        raise ValueError(f"cannot read frozen blob {path}: {err.strerror}") from err
    finally:
        os.close(parent)


def frozen_files(manifest, size, lizard, bash_parser=None):
    rows = json.loads(manifest.read_bytes())
    if not isinstance(rows, list):
        raise ValueError("frozen manifest must contain an array")
    files = {}
    shell = ShellProof(bash_parser)
    for row in rows:
        name = row["path"]
        path = Path(name)
        if path.is_absolute() or ".." in path.parts or not path.name or str(path) != name or name in files:
            raise ValueError(f"invalid frozen logical path: {name}")
        raw = read_blob(Path(row["blob"]))
        if hashlib.sha256(raw).hexdigest() != row["sha256"]:
            raise ValueError(f"frozen blob digest mismatch: {name}")
        files[name] = file_record(size, path, raw, lizard, shell)[0]
    return files


def changed_paths(value):
    paths = json.loads(value)
    if not isinstance(paths, list) or not all(isinstance(name, str) for name in paths):
        raise argparse.ArgumentTypeError("expected an array of changed paths")
    return set(paths)


def main():
    if not sys.flags.isolated or not sys.flags.no_site:
        # Start with stdlib only, including when invoked directly via python -I.
        os.execv(sys.executable, [sys.executable, "-I", "-S", __file__, "--discover-lizard", *sys.argv[1:]])
    parser = argparse.ArgumentParser()
    parser.add_argument("--discover-lizard", action="store_true")
    parser.add_argument("--bash-parser", type=Path)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--changed", type=changed_paths, metavar="JSON")
    group.add_argument("--scope", type=changed_paths, metavar="JSON")
    group.add_argument("--frozen", type=Path, metavar="MANIFEST")
    parser.add_argument("version", nargs="?")
    args = parser.parse_args()
    if args.version and args.frozen is None:
        parser.error("expected version requires --frozen")
    root = Path.cwd()
    lizard = discover_lizard(root) if args.discover_lizard else None
    bash_parser = args.bash_parser
    if bash_parser is not None:
        if not bash_parser.is_absolute() or bash_parser.resolve().is_relative_to(root):
            parser.error("expected an installed Bash parser outside the checkout")
    budget = load_budget()
    if args.frozen is not None:
        if args.version is not None and args.version != getattr(lizard, "version", None):
            raise ValueError("frozen Lizard version mismatch")
        result = frozen_files(args.frozen, budget.dl, lizard, bash_parser)
    else:
        names = budget.dl.git_files(str(root))
        if names is None:
            raise ValueError("refactoring baselines require a Git worktree")
        names = sorted({str(Path(name).relative_to(root)) for name in names})
        changed = args.changed
        if args.scope is not None and "." not in args.scope:
            changed = {name for name in names if name in args.scope or
                       any(str(parent) in args.scope for parent in Path(name).parents)}
        result = structures(root, names, budget, lizard, changed, bash_parser)
    print(json.dumps(result, separators=(",", ":")))


if __name__ == "__main__":
    main()
