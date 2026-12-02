"""Select tracked, approved performance contracts for the working-tree changes."""

import errno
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
    rationale = []
    selected = selected_contracts(root, revision, approved, changed_paths(root, revision), rationale)
    if not selected:
        return {"status": "NOT APPLICABLE", "approved_revision": revision, "selection": rationale}
    report = evaluate(root, revision, selected)
    report["selection"] = rationale
    return report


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


def reviewed_paths(values, label, *, allow_empty=False):
    if not isinstance(values, list) or (not values and not allow_empty) or any(
        not isinstance(p, str) or not p or p == "." or Path(p).is_absolute()
        or ".." in Path(p).parts or str(Path(p)) != p or "\\" in p
        for p in values
    ):
        raise ValueError(f"invalid approved {label}")
    if len(set(values)) != len(values):
        raise ValueError(f"duplicate approved {label}")
    return values


def selected_contracts(root, revision, approved, changed, rationale=None):
    project_scope = os.environ.get("DL_PERF_PROJECT_SCOPE", "0")
    if project_scope not in {"0", "1", "conservative"}:
        raise ValueError("invalid project contract selection mode")
    selected = []
    for path in approved:
        c = json.loads(git("show", revision + ":" + path, cwd=root))
        spec = c["benchmark"]
        directory = Path(path).parent
        impl = Path(spec.get("candidate_root", directory))
        if impl.is_absolute() or ".." in impl.parts or (root / impl).resolve() != root / impl:
            raise ValueError("invalid candidate_root")
        names = spec.get("candidate_files")
        if names is None:
            names = [arg for arg in spec["candidate"]
                     if not Path(arg).is_absolute() and ".." not in Path(arg).parts]
        if s := c.get("scaling"):
            names = [*names, *s["implementations"][c["choice"]]["files"]]
        complete = spec.get("dependency_scope_complete") is True
        dependencies = reviewed_paths(spec.get("dependency_paths"), "dependency paths") if complete else []
        exclusions = reviewed_paths(spec.get("reviewed_non_dependency_paths", []),
                                    "non-dependency paths", allow_empty=True)
        if exclusions and not complete:
            raise ValueError("non-dependency paths require a complete reviewed dependency scope")
        closure = [directory, *(impl / name for name in names), *map(Path, dependencies)]
        matched = sorted(f for f in changed if any(Path(f).is_relative_to(p) for p in closure))
        unknown = sorted(set(changed) - set(matched) - set(exclusions))
        if project_scope == "1":
            reason = "full baseline or cumulative mission"
        elif matched:
            reason = "changed approved dependency"
        elif project_scope == "conservative" and not complete:
            reason = "incomplete dependency scope"
        elif project_scope == "conservative" and unknown:
            reason = "unreviewed changes outside declared dependency scope"
        else:
            reason = None
        if reason:
            if not (root / path).is_file():
                raise ValueError(f"approved contract removed: {path}")
            selected.append((path, root / impl))
        if rationale is not None:
            rationale.append({"contract": path, "selected": bool(reason),
                              "reason": reason or ("explicit dependency scan: no matching path" if project_scope == "0"
                                                   else "no affected dependency; excluded changes explicitly reviewed"),
                              "dependency_scope_complete": complete,
                              "matched_paths": matched, "unreviewed_paths": unknown,
                              "reviewed_exclusions": sorted(set(changed) & set(exclusions))})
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


def archive_failure(stage, code, stderr, fallback):
    reason = stderr[-4000:] or fallback
    result = {"status": "NOT VERIFIED", "failureKind": "INFRASTRUCTURE",
              "stage": stage, "exitCode": code, "reason": reason, "stderr": stderr[-4000:]}
    lower = reason.lower()
    if "edquot" in lower or "disk quota exceeded" in lower:
        result["errno"] = "EDQUOT"
    elif "enospc" in lower or "no space left on device" in lower:
        result["errno"] = "ENOSPC"
    return result


def storage_failure(stage, error):
    return {"status": "NOT VERIFIED", "failureKind": "INFRASTRUCTURE",
            "stage": stage, "errno": errno.errorcode.get(error.errno, str(error.errno)),
            "reason": f"{stage}: {error}"}


def archive_revision(root, revision, tmp):
    stage = "archive_create"
    try:
        with tempfile.TemporaryFile() as archive:
            stage = "archive_pack"
            packed = subprocess.run(["git", "archive", revision], cwd=root, stdout=archive, stderr=subprocess.PIPE)
            if packed.returncode:
                return archive_failure(stage, packed.returncode, packed.stderr.decode(errors="replace"),
                                       "archive creation failed")
            stage = "archive_extract"
            archive.seek(0)
            unpack = subprocess.run(["tar", "-x", "-C", tmp], stdin=archive, capture_output=True, text=True)
            if unpack.returncode:
                return archive_failure(stage, unpack.returncode, unpack.stderr, "archive extraction failed")
    except OSError as error:
        return storage_failure(stage, error)


def evaluate(root, revision, selected):
    stage = "scratch_create"
    try:
        with tempfile.TemporaryDirectory() as tmp:
            stage = "archive"
            failure = archive_revision(root, revision, tmp)
            if failure:
                return failure
            stage = "evaluate"
            return evaluate_contracts(root, revision, selected, tmp)
    except OSError as error:
        return storage_failure(stage, error)


def evaluate_contracts(root, revision, selected, tmp):
    reports = []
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
            reason = result.get("reason")
            if result.get("failureKind") == "BENCHMARK_INPUT" and result.get("leg") == "baseline":
                reason = (reason or "Baseline preparation failed") + (
                    ". The implicit baseline is the approved git archive; supply the executable "
                    "through an approved frozen artifact/contract path. The build string is metadata, not an authorized build command.")
                result["reason"] = reason
            return dict(
                status=result["status"],
                reason=reason,
                approved_revision=revision,
                contracts=reports,
                **{key: result[key] for key in ("failureKind", "stage", "leg", "errno", "wall_ns")
                   if key in result},
            )
    return dict(status="VERIFIED", approved_revision=revision, contracts=reports)
