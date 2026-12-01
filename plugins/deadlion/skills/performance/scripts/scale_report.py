"""Compare confirmation observations within each implementation and distribution."""

import hashlib
import itertools
import math
from collections import defaultdict
from pathlib import Path
from statistics import median
from growth_models import analyze, median_interval
from scale_contract import DEFAULT_MODELS


def summarize(s, report):
    strata = defaultdict(list)
    for row in report["rows"]:
        if row.get("phase") == "exploration":
            continue
        strata[row["implementation"], row["distribution"]].append(row)
    uncertain, violated = False, False
    for (name, dist), rows in strata.items():
        metrics = {}
        for metric in sorted(
            {"wall_ns", "peak_rss_kib"}
            | set(s.get("metrics", []))
            | set(s.get("expected_models", {}))
            | {k for k in rows[0] if k.startswith("reported_")}
        ):
            model = analyze(
                rows,
                s.get("models", DEFAULT_MODELS),
                s["dimensions"],
                metric,
                s["model_tolerance"],
                s.get("confidence", 0.95),
            )
            metrics[metric] = model
            expected = s.get("expected_models", {}).get(metric)
            if expected and name == report["choice"]:
                uncertain |= not any(
                    f.get("within_tolerance") for f in model["fits"]
                ) or not set(model["admissible"]) <= set(expected)
        report["models"].append(
            dict(implementation=name, distribution=dist, metrics=metrics)
        )
        for requirement in s.get("requirements", []):
            if requirement["implementation"] != name:
                continue
            groups = defaultdict(list)
            for r in rows:
                groups[tuple(r["dimensions"].values())].append(r[requirement["metric"]])
            for coord, values in groups.items():
                # Family-wise error across the predeclared quantitative gate checks.
                tests = len(groups) * len(s["distributions"]) * len(s["requirements"])
                interval = median_interval(
                    values, 1 - (1 - s.get("confidence", 0.95)) / tests
                )
                status = (
                    "INCONCLUSIVE"
                    if not interval
                    else (
                        "CONTRADICTED"
                        if interval[0] > requirement["max"]
                        else "VERIFIED"
                        if interval[1] <= requirement["max"]
                        else "INCONCLUSIVE"
                    )
                )
                report["checks"].append(
                    dict(
                        **requirement,
                        distribution=dist,
                        point=coord,
                        interval=interval,
                        status=status,
                    )
                )
                violated |= status == "CONTRADICTED"
                uncertain |= status == "INCONCLUSIVE"
        for req in s.get("growth_limits", []):
            if req["implementation"] != name:
                continue
            confidence = 1 - (1 - s.get("confidence", 0.95)) / (
                2 * len(s["growth_limits"]) * len(s["distributions"])
            )
            ranges = [
                median_interval(
                    [
                        row[req["metric"]]
                        for row in rows
                        if row["dimensions"] == req[key]
                    ],
                    confidence,
                )
                for key in ("from", "to")
            ]
            interval = None
            if all(ranges) and ranges[0][0] > 0:
                interval = [ranges[1][0] / ranges[0][1], ranges[1][1] / ranges[0][0]]
            status = (
                "INCONCLUSIVE"
                if interval is None
                else (
                    "CONTRADICTED"
                    if interval[0] > req["max_ratio"]
                    else "VERIFIED"
                    if interval[1] <= req["max_ratio"]
                    else "INCONCLUSIVE"
                )
            )
            report["checks"].append(
                dict(**req, distribution=dist, interval=interval, status=status)
            )
            violated |= status == "CONTRADICTED"
            uncertain |= status == "INCONCLUSIVE"
    report["status"] = (
        "CONTRADICTED" if violated else "INCONCLUSIVE" if uncertain else "MEASURED"
    )
    report["correctness"] = "VERIFIED"
    report["next_experiments"] = []
    if any(
        m["metrics"]["wall_ns"]["status"] == "INCONCLUSIVE" for m in report["models"]
    ):
        report["next_experiments"].append(
            "Measure additional independent sizes or operation counts within budget."
        )
    if any(m["metrics"]["wall_ns"]["observations"] for m in report["models"]):
        report["next_experiments"].append(
            "Profile both sides of the observed slope change."
        )


def comparisons(s, report):
    by_point = defaultdict(dict)
    for r in report["rows"]:
        if r.get("phase") == "exploration":
            continue
        key = (r["distribution"], tuple(r["dimensions"].values()), r["repetition"])
        by_point[key][r["implementation"]] = r["wall_ns"]
    from pareto import nondominated

    cohort = defaultdict(lambda: defaultdict(list))
    for row in report["rows"]:
        if row.get("phase") != "exploration":
            cohort[row["distribution"], tuple(row["dimensions"].values())][
                row["implementation"]
            ].append(row)
    report["pareto"] = []
    for (dist, coord), group in cohort.items():
        costs = {
            name: tuple(median(r[m] for r in rows) for m in ("wall_ns", "peak_rss_kib"))
            for name, rows in group.items()
        }
        report["pareto"].append(
            dict(
                distribution=dist,
                point=coord,
                median_wall_ns_rss_kib=costs,
                frontier=nondominated(costs),
            )
        )
    for a, b in itertools.combinations(s["implementations"], 2):
        samples = defaultdict(list)
        for (dist, coord, _), times in by_point.items():
            if a in times and b in times:
                samples[dist, coord].append(times[a] / times[b])
        previous = {}
        for (dist, coord), ratios in sorted(samples.items()):
            bounds = median_interval(
                ratios,
                1
                - (1 - s.get("confidence", 0.95))
                / (len(samples) * math.comb(len(s["implementations"]), 2)),
            )
            faster = (
                a
                if bounds and bounds[1] < 1
                else b
                if bounds and bounds[0] > 1
                else None
            )
            record = dict(
                pair=[a, b],
                distribution=dist,
                point=coord,
                median_ratio=median(ratios),
                interval=bounds,
            )
            if faster and len(coord) == 1:
                if dist in previous and previous[dist][0] != faster:
                    record["crossover_bracket"] = [previous[dist][1], coord]
                previous[dist] = (faster, coord)
            report["comparisons"].append(record)


def claim_status(claim, evidence, directory=None):
    """Finite observations support a declared model, never a proof of Big-O."""
    if not evidence or evidence.get("status") != "MEASURED" or evidence.get("correctness") != "VERIFIED":
        return "NOT VERIFIED"
    if evidence.get("complete") is not True:
        return "NOT VERIFIED"
    settings = evidence.get("settings") or {}
    measured = set(settings.get("dimensions") or {})
    dimensions = set(claim.get("dimensions") or [])
    fixed = claim.get("fixed", {})
    # Every varying dimension must be declared. An unobserved constant is an
    # assumption, not a measured fact. Do not mix distributions or sweep axes.
    if not dimensions or dimensions | set(fixed) != measured or dimensions & set(fixed):
        return "NOT VERIFIED"
    workload = claim.get("workload")
    if not workload or not directory:
        return "NOT VERIFIED"
    path = Path(directory) / workload
    if not path.is_file() or (evidence.get("trusted_inputs") or {}).get(workload) != hashlib.sha256(path.read_bytes()).hexdigest():
        return "NOT VERIFIED"
    choice = claim.get("implementation")
    metric = claim.get("metric")
    model = claim.get("model")
    if not all((choice, metric, model)) or choice != evidence.get("choice"):
        return "NOT VERIFIED"
    distributions = settings.get("distributions", [])
    if not distributions or model not in settings.get("models", DEFAULT_MODELS):
        return "NOT VERIFIED"
    rows = [r for r in evidence.get("rows", []) if r.get("implementation") == choice and r.get("phase") == "confirmation"]
    if {r.get("distribution") for r in rows} != set(distributions):
        return "NOT VERIFIED"
    for distribution in distributions:
        cohort = [r for r in rows if r.get("distribution") == distribution]
        if any(set(r.get("dimensions", {})) != measured or
               any(r["dimensions"][name] != value for name, value in fixed.items()) or
               type(r.get(metric)) not in (int, float) or not math.isfinite(r[metric]) or r[metric] <= 0
               for r in cohort):
            return "NOT VERIFIED"
        for dimension in dimensions:
            values = {r["dimensions"][dimension] for r in cohort}
            if len(values) < 3 or max(values) < claim.get("required_max", {}).get(dimension, 0):
                return "NOT VERIFIED"
        # Fit again from the actual confirmation rows. A claimed admissible
        # model or a model fit from a different cohort cannot certify this claim.
        fit = analyze(cohort, settings.get("models", DEFAULT_MODELS),
                      settings["dimensions"], metric,
                      settings.get("model_tolerance", 0.1), settings.get("confidence", 0.95))
        if fit["status"] != "EMPIRICALLY CONSISTENT" or fit["admissible"] != [model] or not fit.get("holdout"):
            return "NOT VERIFIED"
    return "EMPIRICALLY SUPPORTED"


def claim_details(claim, evidence, directory):
    status = claim_status(claim, evidence, directory)
    rows = [r for r in (evidence or {}).get("rows", [])
            if r.get("implementation") == claim.get("implementation") and r.get("phase") == "confirmation"]
    return dict(claim_id=claim["claim_id"], status=status, declaration=claim,
                scope="finite measured model; mathematical derivation and assumptions not proven",
                ranges={dimension: [min(values), max(values)]
                        for dimension in claim.get("dimensions", [])
                        if (values := [r["dimensions"][dimension] for r in rows if dimension in r.get("dimensions", {})])})
