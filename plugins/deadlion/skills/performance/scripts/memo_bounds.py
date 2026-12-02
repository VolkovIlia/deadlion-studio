"""Conditional, finite-state memoization proofs for a restricted Python subset.

No candidate execution. This is a per-call, cold-cache model for builtin
nonnegative integer inputs and standard functools wrappers, not a byte bound
for an arbitrary process or a guarantee about external callers.
"""
import ast

from complexity import integer, name
from recurrence import Unsupported, require, MAX_CONSTANT, MAX_TERMS

RULE = "dl-py-bounded-memo"
MAX_AXES = 4


def decorator_bindings(tree, fn):
    """Recognize only explicit, uniquely bound functools imports.

    Reject top-level executable statements, star imports, duplicate names and
    local shadowing. External monkeypatching is outside the stated model.
    """
    imports, bindings = {}, set()
    for stmt in tree.body:
        if isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Constant) and isinstance(stmt.value.value, str):
            continue
        if isinstance(stmt, (ast.Import, ast.ImportFrom)):
            for item in stmt.names:
                require((isinstance(stmt, ast.Import) and item.name == "functools") or
                        (isinstance(stmt, ast.ImportFrom) and stmt.level == 0 and stmt.module == "functools"),
                        "unmodeled import-time effects")
                key = item.asname or item.name.split(".")[0]
                require(item.name != "*" and key not in bindings, "ambiguous module binding")
                bindings.add(key)
                if isinstance(stmt, ast.Import) and item.name == "functools":
                    imports[key] = "module"
                if isinstance(stmt, ast.ImportFrom) and stmt.level == 0 and stmt.module == "functools":
                    imports[key] = item.name
        elif isinstance(stmt, ast.FunctionDef):
            require(stmt.name not in bindings, "duplicate module function binding")
            bindings.add(stmt.name)
            require(not stmt.returns and not any(arg.annotation for arg in
                    (*stmt.args.posonlyargs, *stmt.args.args, *stmt.args.kwonlyargs)),
                    "executable annotations outside proof subset")
            if stmt is not fn:
                require(not stmt.decorator_list and not stmt.args.defaults and not any(stmt.args.kw_defaults) and
                        not stmt.args.vararg and not stmt.args.kwarg,
                        "other definition may execute code at import time")
                require(not any(isinstance(n, ast.Name) and n.id == fn.name for n in ast.walk(stmt)),
                        "other local code accesses the memoized binding")
        else:
            raise Unsupported("module initialization is outside the memo proof subset")
    return imports


def cache_kind(tree, fn):
    require(len(fn.decorator_list) == 1, "requires one standard unbounded cache decorator")
    imports = decorator_bindings(tree, fn)
    dec = fn.decorator_list[0]
    target = dec.func if isinstance(dec, ast.Call) else dec
    kind = imports.get(name(target))
    if isinstance(target, ast.Attribute) and imports.get(name(target.value)) == "module":
        kind = target.attr
    if kind == "cache" and not isinstance(dec, ast.Call):
        return "functools.cache"
    if kind == "lru_cache" and isinstance(dec, ast.Call) and not dec.args and len(dec.keywords) == 1:
        kw = dec.keywords[0]
        if kw.arg == "maxsize" and isinstance(kw.value, ast.Constant) and kw.value.value is None:
            return "functools.lru_cache(maxsize=None)"
    raise Unsupported("unbounded standard cache binding not established")


def signature(fn):
    args = fn.args
    params = [arg.arg for arg in (*args.posonlyargs, *args.args)]
    require(1 <= len(params) <= MAX_AXES and not (args.vararg or args.kwarg or args.kwonlyargs or args.defaults),
            "requires one to four fixed positional dimensions")
    require(fn.name not in params and len(params) == len(set(params)), "recursive binding or parameter identity ambiguous")
    return params


def base_thresholds(fn, params):
    require(len(fn.body) == 2 and isinstance(fn.body[0], ast.If) and isinstance(fn.body[1], ast.Return),
            "requires a base guard followed by one scalar return")
    guard = fn.body[0]
    require(not guard.orelse and len(guard.body) == 1 and isinstance(guard.body[0], ast.Return),
            "requires returning base guard")
    tests = guard.test.values if isinstance(guard.test, ast.BoolOp) and isinstance(guard.test.op, ast.Or) else [guard.test]
    bounds = {}
    for test in tests:
        require(isinstance(test, ast.Compare) and len(test.ops) == 1 and
                isinstance(test.ops[0], (ast.Lt, ast.LtE)) and name(test.left) in params,
                "requires OR of constant per-axis base comparisons")
        dim = name(test.left)
        k = integer(test.comparators[0])
        require(k is not None and dim not in bounds, "ambiguous base threshold")
        bound = k - int(isinstance(test.ops[0], ast.Lt))
        require(0 <= bound <= MAX_CONSTANT, "base threshold outside supported domain")
        bounds[dim] = bound
    require(set(bounds) == set(params), "base guard must cover every dimension")
    return bounds


def transitions(fn, params, bounds):
    calls = []
    def visit(node, allow_calls):
        if isinstance(node, ast.Name):
            require(node.id in params, "free or unknown scalar name")
        elif isinstance(node, ast.Constant):
            require(type(node.value) in (int, bool, type(None)), "non-scalar literal")
        elif isinstance(node, ast.BinOp):
            # Multiplication of recursive results can itself cause exponential
            # integer bit growth. Keep it outside this deliberately small proof.
            require(isinstance(node.op, (ast.Add, ast.Sub)), "unsupported scalar operator")
            visit(node.left, allow_calls)
            visit(node.right, allow_calls)
        elif isinstance(node, ast.UnaryOp):
            require(isinstance(node.op, (ast.UAdd, ast.USub)), "unsupported unary operator")
            visit(node.operand, allow_calls)
        elif isinstance(node, ast.Call):
            require(allow_calls and name(node.func) == fn.name and len(node.args) == len(params)
                    and not node.keywords, "unresolved call or noncanonical cache key")
            deltas = []
            for dim, arg in zip(params, node.args):
                if name(arg) == dim:
                    deltas.append(0)
                    continue
                require(isinstance(arg, ast.BinOp) and isinstance(arg.op, ast.Sub) and name(arg.left) == dim,
                        "cache key transition is not componentwise nonincreasing")
                k = integer(arg.right)
                require(k is not None and 1 <= k <= bounds[dim] + 1,
                        "cache key transition may leave the nonnegative domain")
                deltas.append(k)
            require(any(deltas), "recursive key does not strictly decrease")
            calls.append(deltas)
            require(len(calls) <= MAX_TERMS, "memo transition limit exceeded")
        else:
            raise Unsupported("unsupported expression in memoized scalar model")
    visit(fn.body[0].body[0].value, False)
    visit(fn.body[1].value, True)
    require(bool(calls), "no recursive transitions")
    return calls


def extract(tree, fn):
    kind = cache_kind(tree, fn)
    params = signature(fn)
    bounds = base_thresholds(fn, params)
    calls = transitions(fn, params, bounds)
    active = [dim for i, dim in enumerate(params) if any(call[i] for call in calls)]
    cardinality = "*".join(f"({dim}+1)" for dim in active)
    depth = " + ".join(active)
    order = "*".join(active)
    return dict(status="SOLVED_MODEL", family="memoized-polynomial-upper-bound",
                dimension=active[0], dimensions=params, activeDimensions=active, order=f"O({order}) scalar work",
                recurrence="Memoized state DAG with componentwise decreasing integer keys",
                reviewRequired=False, cacheKind=kind, baseThresholds=bounds,
                keyTransitions=calls, stateUpperBound=cardinality,
                stackFrameUpperBound=f"1 + {depth}",
                spaceOrder=f"O({order} + {'+'.join(active)}) cache entries and stack frames",
                derivation="All keys stay in the finite product of initial integer intervals; the sum of active coordinates strictly decreases on every recursive edge. Each state is evaluated at most once in a serial unbounded cache.",
                assumptions=["single invocation starting with an empty standard functools cache",
                             "nonnegative builtin integer arguments, serial execution, no cache clearing or rebinding",
                             "scalar unit-cost arithmetic and lookup; Python recursion limit and integer bit sizes are not modeled",
                             "cache lifetime across independent invocations is not bounded by this result"])


def proof_rows(tree, path):
    candidates = [fn for fn in tree.body if isinstance(fn, ast.FunctionDef) and fn.decorator_list]
    # The binding proof admits no other decorated definition. Reject up front
    # rather than performing a full module walk once per decorated function.
    if len(candidates) != 1:
        return
    fn = candidates[0]
    try:
        row = extract(tree, fn)
    except Unsupported:
        return
    yield dict(row, file=str(path), symbol=fn.name, line=fn.lineno, column=fn.col_offset+1)


def apply_proofs(path, tree, diagnostics, models):
    """Resolve only matching direct recursion witnesses, never other risks.

    A proof of finite key cardinality is conditional, and does not waive
    independent allocation, functional, interprocedural or measured checks.
    """
    from pathlib import Path
    # A local module may shadow the stdlib name. Do not waive recursion
    # witnesses when such a binding is visible next to this source.
    parent = Path(path).resolve().parent
    if (parent / "functools.py").exists() or (parent / "functools" / "__init__.py").exists():
        return models
    proofs = list(proof_rows(tree, path))
    if not proofs:
        return models
    by_site = {(p["line"], p["symbol"]): p for p in proofs}
    resolved = Path(path).resolve()
    for d in diagnostics:
        if d.get("source") != "python-complexity" or d.get("rule") != "dl-py-additive-branching":
            continue
        if Path(d["file"]).resolve() != resolved:
            continue
        proof = by_site.get((d["line"], d.get("symbol")))
        if not proof or d.get("range", {}).get("startColumn") != proof["column"] or d.get("growth", {}).get("dimension") not in proof["dimensions"]:
            continue
        d["growth"] = dict(d["growth"], reviewRequired=False, memoization=proof)
        d["category"] = "complexity-model"
        d["severity"] = "INFO"
        d["explanation"] += " Conditional finite-state proof: " + proof["stateUpperBound"] + " states; " + proof["order"] + "."
        d["confirm"] = "Check model assumptions, cache lifetime and actual memory budget."
    return [m for m in models if (m["line"],m["symbol"]) not in by_site] + proofs
