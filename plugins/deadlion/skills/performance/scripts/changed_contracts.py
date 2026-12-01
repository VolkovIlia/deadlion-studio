"""Select tracked, approved performance contracts for the working-tree changes."""

import json
import os
from pathlib import Path
import subprocess
import tempfile


def git(*args, cwd=None):
    return subprocess.check_output(["git", "--no-optional-locks", *args], cwd=cwd)


def files(data):
    return set(map(os.fsdecode, filter(None, data.split(b"\0"))))


def check():
    where = subprocess.run(["git", "rev-parse", "--show-toplevel"], capture_output=True)
    if where.returncode:
        return {"status": "NOT APPLICABLE"}
    root = Path(os.fsdecode(where.stdout).rstrip("\n"))
    revision = approved_revision(root)
    if revision is None:
        return {"status": "NOT APPLICABLE"}
    approved = sorted(
        p
        for p in files(
            git(
                "ls-tree",
                "-rz",
                "--name-only",
                revision,
                "--",
                ".performance",
                cwd=root,
            )
        )
        if Path(p).name == "contract.json"
    )
    if not approved:
        return {"status": "NOT APPLICABLE"}
    selected = selected_contracts(root, revision, approved, changed_paths(root, revision))
    if not selected:
        return {"status": "NOT APPLICABLE"}
    return evaluate(root, revision, selected)


def approved_revision(root):
    resolved = subprocess.run(
        [
            "git",
            "rev-parse",
            "--verify",
            "--end-of-options",
            os.getenv("DL_PERF_BASE", "HEAD") + "^{commit}",
        ],
        cwd=root,
        capture_output=True,
    )
    if resolved.returncode:
        if (
            "DL_PERF_BASE" not in os.environ
            and not subprocess.run(
                ["git", "for-each-ref", "--count=1"],
                cwd=root,
                capture_output=True,
                check=True,
            ).stdout
        ):
            return None
        raise ValueError("approved base revision unavailable")
    return resolved.stdout.decode().strip()


def changed_paths(root, revision):
    changed = files(
        git("diff", "--no-renames", "--name-only", "-z", revision, "--", cwd=root)
    )
    changed |= files(git("ls-files", "--others", "--exclude-standard", "-z", cwd=root))
    changed |= files(git("diff", "--cached", "--no-renames", "--name-only", "-z", revision, "--", cwd=root))
    return changed


def selected_contracts(root, revision, approved, changed):
    project_scope = os.environ.get("DL_PERF_PROJECT_SCOPE", "0")
    selected = []
    for path in approved:
        c = json.loads(git("show", revision + ":" + path, cwd=root))
        directory = Path(path).parent
        impl = Path(c["benchmark"].get("candidate_root", directory))
        if (
            impl.is_absolute()
            or ".." in impl.parts
            or (root / impl).resolve() != root / impl
        ):
            raise ValueError("invalid candidate_root")
        names = c["benchmark"].get("candidate_files")
        if names is None:
            names = [
                arg
                for arg in c["benchmark"]["candidate"]
                if not Path(arg).is_absolute() and ".." not in Path(arg).parts
            ]
        if s := c.get("scaling"):
            names = [*names, *s["implementations"][c["choice"]]["files"]]
        dependencies = c["benchmark"].get("dependency_paths")
        complete = c["benchmark"].get("dependency_scope_complete") is True and dependencies
        if complete:
            if not isinstance(dependencies, list) or any(not isinstance(p, str) or not p or Path(p).is_absolute() or ".." in Path(p).parts or p == "." for p in dependencies):
                raise ValueError("invalid approved dependency paths")
        matched = any(Path(f).is_relative_to(directory) for f in changed) or bool(any(Path(f).is_relative_to(impl / name) for f in changed for name in names)) or bool(complete and any(Path(f).is_relative_to(p) for f in changed for p in dependencies))
        if project_scope == "1" or (project_scope == "conservative" and not complete) or matched:
            if not (root / path).is_file():
                raise ValueError(f"approved contract removed: {path}")
            selected.append((path, root / impl))
    return selected


def child_evidence(process):
    """Preserve infrastructure diagnostics, including when a child cannot write JSON."""
    try:
        report = json.loads(process.stdout)
        if not isinstance(report, dict) or not isinstance(report.get("status"), str):
            raise ValueError("missing verifier status")
    except (ValueError, TypeError) as error:
        return {"status": "NOT VERIFIED", "exitCode": process.returncode,
                "reason": f"Invalid verifier output: {error}\n{process.stderr or process.stdout}"[-4000:]}
    if report["status"] == "VERIFIED" and process.returncode:
        report["status"] = "NOT VERIFIED"
        report["reason"] = process.stderr[-4000:] or f"Verifier exited {process.returncode}"
    if report["status"] != "VERIFIED":
        report["reason"] = str(report.get("reason") or process.stderr or report["status"])[-4000:]
    return report


def evaluate(root, revision, selected):
    reports = []
    with tempfile.TemporaryDirectory() as tmp:
        with tempfile.TemporaryFile() as archive:
            packed = subprocess.run(["git", "archive", revision], cwd=root, stdout=archive, stderr=subprocess.PIPE)
            if packed.returncode:
                return {"status": "NOT VERIFIED", "failureKind": "INFRASTRUCTURE",
                        "stage": "archive_pack", "exitCode": packed.returncode,
                        "reason": packed.stderr.decode(errors="replace")[-4000:] or "archive creation failed"}
            archive.seek(0)
            unpack = subprocess.run(["tar", "-x", "-C", tmp], stdin=archive, capture_output=True, text=True)
            if unpack.returncode:
                return {"status": "NOT VERIFIED", "failureKind": "INFRASTRUCTURE",
                        "stage": "archive_extract", "exitCode": unpack.returncode,
                        "reason": unpack.stderr[-4000:] or "archive extraction failed"}
        gate = Path(__file__).with_name("dl-perf-gate")
        for path, impl in selected:
            r = subprocess.run(
                [gate, Path(tmp) / path, "--candidate-dir", impl, "--isolated"],
                capture_output=True,
                text=True,
            )
            result = child_evidence(r)
            contract = json.loads((Path(tmp) / path).read_bytes())
            result["scope"] = {
                "contract": path,
                "candidate_root": str(impl.relative_to(root)),
                "candidate_files": contract["benchmark"].get("candidate_files"),
                "workload": contract["workload"],
            }
            reports.append(result)
            if r.returncode or result["status"] != "VERIFIED":
                return dict(
                    status=result["status"],
                    reason=result.get("reason"),
                    approved_revision=revision,
                    contracts=reports,
                )
    return dict(status="VERIFIED", approved_revision=revision, contracts=reports)
