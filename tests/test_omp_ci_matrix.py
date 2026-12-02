import importlib.util
from pathlib import Path
import pytest

spec = importlib.util.spec_from_file_location("omp_ci_matrix", Path(__file__).with_name("omp_ci_matrix.py"))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


def release(v="99.0.0", digest="a"*64):
    return {"tag_name":"v"+v, "draft":False, "prerelease":False, "assets":[
        {"name":"omp-linux-x64", "digest":"sha256:"+digest,
         "browser_download_url":f"https://github.com/can1357/oh-my-pi/releases/download/v{v}/omp-linux-x64"}]}


def test_future_stable_release_is_automatically_selected():
    rows = m.matrix(release())["include"]
    future = [row for row in rows if row["version"] == "99.0.0"]
    assert {row["scenario"] for row in future} == set(m.SCENARIOS)
    assert all(row["extended"] and row["sha256"] == "a"*64 for row in future)
    expected_versions = {"99.0.0", "19.4.0", "19.3.0", "19.2.1", "19.2.0"}
    for scenario in ("requalify_smoke", "autonomy_smoke", "marketplace_upgrade_smoke"):
        assert {r["version"] for r in rows if r["scenario"] == scenario} == expected_versions
    assert m.matrix(release(), latest_only=True)["include"] == future


def test_duplicate_legacy_release_is_not_added_twice():
    rows = m.matrix(release("19.4.0",m.LEGACY["19.4.0"]))["include"]
    assert {r["version"] for r in rows} == set(m.LEGACY)
    assert {r["scenario"] for r in rows if r["version"] == "19.4.0"} == set(m.SCENARIOS)
    assert len({(r["version"],r["scenario"]) for r in rows}) == len(rows)


@pytest.mark.parametrize("mutate", [
    lambda r:r.update(prerelease=True),
    lambda r:r.update(draft=True),
    lambda r:r.update(tag_name="v99.0.0-beta"),
    lambda r:r.update(assets=[]),
    lambda r:r["assets"][0].update(digest=None),
    lambda r:r["assets"][0].update(browser_download_url="https://example.com/omp"),
])
def test_unqualified_release_metadata_fails_closed(mutate):
    r = release()
    mutate(r)
    with pytest.raises(ValueError):
        m.matrix(r)


def test_pinned_asset_digest_cannot_silently_change():
    with pytest.raises(ValueError):
        m.matrix(release("19.4.0"))
