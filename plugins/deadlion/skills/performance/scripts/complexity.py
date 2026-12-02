"""Bounded AST witnesses for potentially exponential Python work.

This is a risk detector, not an asymptotic proof or a Python interpreter.
It does not execute candidate code. Mutually exclusive branches are separated;
ordinary divide-and-conquer and arithmetic powers are not branching witnesses.
"""

import ast

MAX_NODES = 100_000
MAX_RECURSIVE_DIMENSIONS = 32
RULE_RECURSION = "dl-py-additive-branching"
RULE_ENUMERATION = "dl-py-combinatorial-enumeration"
SCOPES = (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)
FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
TRY_NODES = (ast.Try, getattr(ast, "TryStar", ast.Try))
CONSUMERS = {"list", "tuple", "set", "frozenset", "dict", "sum", "sorted", "min", "max", "any", "all"}


def owned(nodes):
    pending = list(reversed(nodes))
    while pending:
        node = pending.pop()
        if isinstance(node, SCOPES):
            continue
        yield node
        pending.extend(reversed(list(ast.iter_child_nodes(node))))


def integer(node):
    if isinstance(node, ast.Constant) and type(node.value) is int:
        return node.value


def name(node):
    return node.id if isinstance(node, ast.Name) else None


def parameters(fn):
    args = fn.args
    return [arg.arg for arg in (*args.posonlyargs, *args.args, *args.kwonlyargs)]


def recursive(fn, call):
    if isinstance(call.func, ast.Name):
        return call.func.id == fn.name
    args = parameters(fn)
    return (isinstance(call.func, ast.Attribute) and call.func.attr == fn.name
            and args and args[0] in {"self", "cls"} and name(call.func.value) == args[0])


def step(arg, dimension):
    """Recognize additive progress in either direction, not multiplicative shrinkage."""
    if isinstance(arg, ast.BinOp) and name(arg.left) == dimension:
        if isinstance(arg.op, ast.Sub):
            k = integer(arg.right)
            return k is not None and k > 0
        if isinstance(arg.op, ast.Add):
            k = integer(arg.right)
            if k is not None and k > 0:
                return True
            if isinstance(arg.right, ast.UnaryOp):
                k = integer(arg.right.operand)
                return isinstance(arg.right.op, ast.USub) and k is not None and k > 0
    if isinstance(arg, ast.Subscript) and name(arg.value) == dimension and isinstance(arg.slice, ast.Slice):
        s = arg.slice
        lower = integer(s.lower)
        upper = s.upper
        return s.step is None and (
            (lower is not None and lower > 0 and upper is None)
            or (s.lower is None and isinstance(upper, ast.UnaryOp) and isinstance(upper.op, ast.USub)
                and (integer(upper.operand) or 0) > 0)
        )
    return False


def decreases(fn, call):
    if not recursive(fn, call):
        return ()
    formals = [arg.arg for arg in (*fn.args.posonlyargs, *fn.args.args)]
    if isinstance(call.func, ast.Attribute):
        formals = formals[1:]
    actual = dict(zip(formals, call.args))
    actual.update({kw.arg: kw.value for kw in call.keywords if kw.arg is not None})
    return tuple(p for p, arg in actual.items() if step(arg, p))


class PreferredPath(tuple):
    """Capped path with a required call site in its first slot."""


def cat(a, b):
    if a is None or b is None:
        return None
    if not a or not b:
        return a or b
    if isinstance(b, PreferredPath) and not isinstance(a, PreferredPath):
        a, b = b, a
    pair = (a + b)[:2]
    return PreferredPath(pair) if isinstance(a, PreferredPath) else pair


def best(*paths):
    return max((p for p in paths if p is not None),
               key=lambda p: len(p) + 3 * isinstance(p, PreferredPath), default=None)


def expression(node, matches):
    if isinstance(node, SCOPES):
        return ()
    if isinstance(node, ast.IfExp):
        return cat(expression(node.test, matches),
                   best(expression(node.body, matches), expression(node.orelse, matches)))
    result = ()
    for child in ast.iter_child_nodes(node):
        result = cat(result, expression(child, matches))
    key = id(node)
    if key not in matches:
        return result
    return cat(result, matches[key] if isinstance(matches, dict) else (node.lineno,))


def repeatable(node):
    if isinstance(node, (ast.For, ast.AsyncFor)):
        it = node.iter
        if isinstance(it, (ast.Tuple, ast.List, ast.Set)):
            return len(it.elts) >= 2
        if isinstance(it, ast.Call) and name(it.func) == "range" and len(it.args) == 1:
            count = integer(it.args[0])
            return count is None or count >= 2
    if isinstance(node, ast.While) and isinstance(node.test, ast.Constant):
        return bool(node.test.value)
    return True


def suite(nodes, matches):
    """Return max witnesses on continuing and exiting paths, each capped at two."""
    live, done = (), None
    for node in nodes:
        if live is None:
            break
        cont, stop = statement(node, matches)
        done = best(done, cat(live, stop))
        live = cat(live, cont)
    return live, done


def statement(node, matches):
    if isinstance(node, SCOPES):
        return (), None
    if isinstance(node, ast.If):
        head = expression(node.test, matches)
        a, b = suite(node.body, matches)
        c, d = suite(node.orelse, matches)
        return cat(head, best(a, c)), cat(head, best(b, d))
    if isinstance(node, (ast.Return, ast.Raise)):
        return None, expression(node, matches)
    if isinstance(node, (ast.Break, ast.Continue)):
        return None, ()
    if isinstance(node, (ast.For, ast.AsyncFor, ast.While)):
        head = expression(node.iter if not isinstance(node, ast.While) else node.test, matches)
        live, done = suite(node.body, matches)
        # Only duplicate a continuing path. A return cannot iterate again.
        # Break/continue complicate loop exit; do not infer multiplicity there.
        controls = any(isinstance(n, (ast.Break, ast.Continue)) for n in owned(node.body))
        repeated = cat(live, live) if repeatable(node) and not controls else live
        tail, tail_done = suite(node.orelse, matches)
        work = best((), live, repeated)
        return cat(head, cat(work, tail)), cat(head, best(cat(work, done), cat(work, tail_done)))
    if isinstance(node, (ast.With, ast.AsyncWith)):
        head = ()
        for item in node.items:
            head = cat(head, expression(item.context_expr, matches))
        live, done = suite(node.body, matches)
        return cat(head, live), cat(head, done)
    if isinstance(node, ast.Match):
        head = expression(node.subject, matches)
        choices = [suite(case.body, matches) for case in node.cases]
        return cat(head, best((), *(p[0] for p in choices))), cat(head, best(*(p[1] for p in choices)))
    if isinstance(node, TRY_NODES):
        # Handlers are alternatives, but a body prefix may execute before one.
        body = best(*suite(node.body, matches))
        handlers = best((), *(best(*suite(h.body, matches)) for h in node.handlers))
        tail = best(best(*suite(node.orelse, matches)), handlers)
        final = best(*suite(node.finalbody, matches))
        return cat(cat(body, tail), final), None
    return expression(node, matches), None


def report(path, node, symbol, dimension, rule, family, witness, message):
    return dict(
        source="python-complexity", file=str(path), line=node.lineno, symbol=symbol,
        range=dict(startLine=node.lineno, startColumn=node.col_offset + 1,
                   endLine=node.lineno, endColumn=node.col_offset + 2, unit="UTF-8 byte"),
        rule=rule, severity="ERROR", confidence="heuristic", category="algorithmic",
        growth=dict(operation="branching-recursion" if rule == RULE_RECURSION else "enumerate",
                    boundary="input", dimension=dimension, collection=dimension,
                    family=family, reviewRequired=True),
        witness=[dict(line=line) for line in witness],
        explanation=message,
        confirm="Remove the growth risk or supply explicitly approved bounded-workload evidence for this finding.",
    )


def recursion(path, fn, nodes):
    matches = {}
    for call in (n for n in nodes if isinstance(n, ast.Call)):
        for dim in decreases(fn, call):
            matches.setdefault(dim, set()).add(id(call))
    if len(matches) > MAX_RECURSIVE_DIMENSIONS:
        raise ValueError(f"complexity analysis exceeds recursive-dimension limit at {path}:{fn.lineno}")
    found = False
    for dim, sites in matches.items():
        witness = best(*suite(fn.body, sites))
        if witness and len(witness) >= 2:
            found = True
            yield report(path, fn, fn.name, dim, RULE_RECURSION, "potentially-exponential", witness,
                         "Multiple recursive calls with additive input steps can execute on one path. "
                         "Check overlapping states, cache key cardinality and worst-case recurrence; "
                         "a cache annotation alone does not establish a bound.")
    if not found and len(matches) > 1:
        witness = best(*suite(fn.body, set().union(*matches.values())))
        if witness and len(witness) >= 2:
            dims = sorted(matches)
            row = report(path, fn, fn.name, dims[0], RULE_RECURSION,
                         "multi-axis-combinatorial", witness,
                         "Branching recursion changes different input dimensions. "
                         "A single-axis sweep cannot resolve this coupled growth risk.")
            row["growth"]["coupledDimensions"] = dims
            yield row


def aliases(nodes, body, params):
    stores = {}
    for node in nodes:
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
            stores[node.id] = stores.get(node.id, 0) + 1
    result = {}
    for stmt in body:
        if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1:
            target, value = stmt.targets[0], stmt.value
        elif isinstance(stmt, ast.AnnAssign):
            target, value = stmt.target, stmt.value
        else:
            continue
        key = name(target)
        if key and key not in params and stores.get(key) == 1 and value is not None:
            result[key] = value
    return result


def dimension(node, bindings):
    key = name(node)
    if key:
        if integer(bindings.get(key)) is not None:
            return None
        return key
    if isinstance(node, ast.Call) and name(node.func) in {"len", "range"} and len(node.args) == 1:
        return dimension(node.args[0], bindings)
    if isinstance(node, ast.BinOp) and isinstance(node.op, (ast.Add, ast.Sub, ast.Mult)):
        if integer(node.right) is not None:
            return dimension(node.left, bindings)
        if isinstance(node.op, (ast.Add, ast.Mult)) and integer(node.left) is not None:
            return dimension(node.right, bindings)
    return None


def itertools_names(nodes):
    modules, functions = set(), {}
    for node in nodes:
        if isinstance(node, ast.Import):
            modules.update(a.asname or a.name for a in node.names if a.name == "itertools")
        if isinstance(node, ast.ImportFrom) and node.module == "itertools" and not node.level:
            functions.update({a.asname or a.name: a.name for a in node.names})
    return modules, functions


def exponent(node, bindings):
    if isinstance(node, ast.BinOp):
        base = integer(node.left)
        if ((isinstance(node.op, ast.Pow) and base is not None and base >= 2)
                or (isinstance(node.op, ast.LShift) and base is not None and base >= 1)):
            return dimension(node.right, bindings)
    if isinstance(node, ast.Call) and name(node.func) == "pow" and len(node.args) == 2:
        if (integer(node.args[0]) or 0) >= 2:
            return dimension(node.args[1], bindings)
    return None


def iterator_risk(node, bindings, modules, functions):
    if name(node) in bindings:
        node = bindings[name(node)]
    if not isinstance(node, ast.Call):
        return None
    if name(node.func) == "range" and 1 <= len(node.args) <= 3:
        if len(node.args) > 1 and integer(node.args[0]) is None:
            return None
        if len(node.args) == 3 and (integer(node.args[2]) or 0) <= 0:
            return None
        bound = node.args[0 if len(node.args) == 1 else 1]
        if name(bound) in bindings:
            bound = bindings[name(bound)]
        dim = exponent(bound, bindings)
        return (dim, "exponential") if dim else None
    operation = functions.get(name(node.func))
    if isinstance(node.func, ast.Attribute) and name(node.func.value) in modules:
        operation = node.func.attr
    if operation == "product":
        repeat = next((kw.value for kw in node.keywords if kw.arg == "repeat"), None)
        dim = dimension(repeat, bindings)
        if dim and node.args and all(isinstance(a, (ast.List, ast.Tuple, ast.Set)) and len(a.elts) <= 1
                                     for a in node.args):
            return None
        if not dim:
            for arg in node.args:
                if isinstance(arg, ast.Starred) and isinstance(arg.value, ast.BinOp) and isinstance(arg.value.op, ast.Mult):
                    pools, count = arg.value.left, arg.value.right
                    if isinstance(pools, (ast.List, ast.Tuple)) and pools.elts:
                        dim = dimension(count, bindings)
                        if dim:
                            break
        return (dim, "exponential") if dim else None
    if operation in {"permutations", "combinations", "combinations_with_replacement"} and node.args:
        r = node.args[1] if len(node.args) > 1 else next(
            (kw.value for kw in node.keywords if kw.arg == "r"), None)
        if r is not None and not dimension(r, bindings):
            return None
        if r is None and operation != "permutations":
            return None
        dim = dimension(node.args[0], bindings)
        return (dim, "factorial" if operation == "permutations" and r is None else "combinatorial") if dim else None
    return None


def enumeration(path, scope, nodes, global_imports):
    body = scope.body
    bindings = aliases(nodes, body, parameters(scope) if isinstance(scope, FUNCTIONS) else ())
    local_modules, local_functions = itertools_names(nodes)
    modules = global_imports[0] | local_modules
    functions = {**global_imports[1], **local_functions}
    for node in nodes:
        if isinstance(node, (ast.For, ast.AsyncFor, ast.comprehension)):
            iterator = node.iter
        elif isinstance(node, ast.YieldFrom):
            iterator = node.value
        elif isinstance(node, ast.Call) and name(node.func) in CONSUMERS and len(node.args) == 1:
            iterator = node.args[0]
        else:
            continue
        risk = iterator_risk(iterator, bindings, modules, functions)
        if risk:
            dim, family = risk
            site = node if hasattr(node, "lineno") else iterator
            yield report(path, site, getattr(scope, "name", "<module>"), dim, RULE_ENUMERATION,
                         family, [site.lineno],
                         "An iterator with potentially exponential or combinatorial cardinality is consumed. "
                         "Bound actual search states, use a polynomial alternative when possible, "
                         "and verify worst-case work and output size.")


def findings(path, source):
    tree = ast.parse(source, filename=str(path))
    all_nodes = list(ast.walk(tree))
    if len(all_nodes) > MAX_NODES:
        raise ValueError(f"complexity analysis exceeds AST node limit at {path}")
    global_imports = itertools_names(list(owned(tree.body)))
    for scope in [tree, *(n for n in all_nodes if isinstance(n, (*FUNCTIONS, ast.ClassDef)))]:
        nodes = list(owned(scope.body))
        if isinstance(scope, FUNCTIONS):
            yield from recursion(path, scope, nodes)
        yield from enumeration(path, scope, nodes, global_imports)
