import json
from pathlib import Path
import runpy
import sys

import pytest

SCRIPTS = Path(__file__).resolve().parents[1] / "plugins/deadlion/skills/performance/scripts"


def load(monkeypatch):
    monkeypatch.syspath_prepend(str(SCRIPTS))
    return runpy.run_path(str(SCRIPTS/"dl-scale-plan"))


def fixture():
    return dict(max_inputs={"n":32,"m":16},distributions=["uniform","skew"],
                implementation="candidate",budgets={"instructions":100000,"peak_rss_kib":65536},
                axis_exponents={"n":1,"m":2})


def test_grid_proposal_covers_all_slices_without_executing(monkeypatch):
    m=load(monkeypatch)
    spec=fixture()
    out=m["propose"](spec)
    assert out["status"]=="PROPOSAL_ONLY" and out["requiresOperatorApproval"]
    assert out["dimensions"]=={"n":[4,8,16,32],"m":[2,4,8,16]}
    assert out["maxPointsRequired"]==32
    assert len(out["growth_limits"])==16
    assert len(out["requirements"])==2 and "generator" not in out and "implementations" not in out
    for limit in out["growth_limits"]:
        changed=[k for k in spec["max_inputs"] if limit["from"][k]!=limit["to"][k]]
        assert len(changed)==1
        key=changed[0]
        assert limit["max_ratio"]==(limit["to"][key]/limit["from"][key])**spec["axis_exponents"][key]


@pytest.mark.parametrize("change",[
    {"max_inputs":{"n":3}},
    {"axis_exponents":{"n":4,"m":2}},
    {"budgets":{"peak_rss_kib":65536}},
    {"budgets":{"wall_ns":float("inf")}},
    {"distributions":["same","same"]},
    {"distributions":[str(i) for i in range(9)]},
    {"implementation":""},
])
def test_bad_proposals_fail(monkeypatch,change):
    spec=fixture()
    spec.update(change)
    with pytest.raises(ValueError):
        load(monkeypatch)["propose"](spec)
