"""Pin one official stable oh-my-pi release per workflow, plus legacy controls."""
import json
import os
import re
import sys
from pathlib import Path

LEGACY = {
    "19.4.0": "2f1c455f5c29d349608971fbb0f2b188e94868924fd447ef5107ac43209463f5",
    "19.3.0": "426c08121237d300912ae86359bc3d5c56feb52e0b8b2159d7ec782468faed96",
    "19.2.1": "e8b937f9bf023baa147bdd300ad5421af0a6ef8b1f350c47a9a93d5fca94feca",
    "19.2.0": "74cb641d3fcdc22fa3f2141dafa4e66c9fc581d7d2d71753e690160980472c31",
}
SCENARIOS = (
    "engineering_smoke", "engineering_evolution", "autoresearch_smoke",
    "refactoring_smoke", "stability_smoke", "recovery_smoke", "long_campaign_smoke",
    "lsp_matrix", "rust_lsp_smoke", "storage_smoke", "runtime_upgrade_smoke",
    "moved_checkout_smoke", "requalify_smoke", "marketplace_upgrade_smoke", "autonomy_smoke",
)
EXTENDED = {"rust_lsp_smoke", "storage_smoke"}


def matrix(release, latest_only=False):
    tag = release.get("tag_name", "")
    if release.get("draft") is not False or release.get("prerelease") is not False or not re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+", tag):
        raise ValueError("Expected a published stable oh-my-pi semantic-version release")
    version = tag[1:]
    assets = [a for a in release.get("assets", []) if a.get("name") == "omp-linux-x64"]
    if len(assets) != 1:
        raise ValueError("Expected exactly one official Linux x64 binary")
    asset = assets[0]
    expected = f"https://github.com/can1357/oh-my-pi/releases/download/{tag}/omp-linux-x64"
    digest = asset.get("digest") or ""
    if asset.get("browser_download_url") != expected or not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
        raise ValueError("Official asset URL or SHA-256 digest unavailable")
    sha = digest.split(":", 1)[1]
    if version in LEGACY and LEGACY[version] != sha:
        raise ValueError("Previously pinned official asset digest changed")
    versions = {} if latest_only else dict(LEGACY)
    versions[version] = sha
    rows = []
    for v, checksum in versions.items():
        extended = v in (version, "19.4.0")
        for scenario in SCENARIOS:
            if scenario in EXTENDED and not extended:
                continue
            rows.append(dict(version=v, sha256=checksum, scenario=scenario, extended=extended))
    return {"include": rows}


if __name__ == "__main__":
    release = json.loads(Path(sys.argv[1]).read_text())
    print("matrix=" + json.dumps(matrix(release, os.environ.get("DL_LATEST_ONLY") == "1"), separators=(",", ":")))
