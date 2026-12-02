"""AST allocation witnesses and conditional peak-live storage models.

Only explicit sequence slots and recursion frames are counted. No allocator
byte claims, output-size lower bounds, or arbitrary alias/lifetime analysis.
"""
import ast

from complexity import (FUNCTIONS, MAX_NODES, aliases, dimension, exponent, integer,
                        itertools_names, iterator_risk, name, owned, parameters, report)

RULE = "dl-py-superpolynomial-storage"


def sequence(node):
    return isinstance(node, (ast.List, ast.Tuple)) and bool(node.elts)


def materialization(node, bindings, modules, functions):
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Mult):
        for seq, count in ((node.left, node.right), (node.right, node.left)):
            if sequence(seq):
                count = bindings.get(name(count), count)
                dim = exponent(count, bindings)
                if dim:
                    return dim, "exponential"
    if isinstance(node, ast.Call) and name(node.func) in {"list", "tuple", "sorted", "bytearray"} and len(node.args) == 1 and not node.keywords:
        risk = iterator_risk(node.args[0], bindings, modules, functions)
        if risk:
            return risk
        if name(node.func) == "bytearray":
            dim = exponent(bindings.get(name(node.args[0]), node.args[0]), bindings)
            if dim:
                return dim, "exponential"
    # Only unfiltered full comprehensions: a filter can bound output size.
    if isinstance(node, ast.ListComp) and len(node.generators) == 1 and not node.generators[0].ifs:
        return iterator_risk(node.generators[0].iter, bindings, modules, functions)
    return None


def loop_dimension(node, bindings):
    it = node.iter
    if isinstance(it, ast.Call) and name(it.func) == "range" and len(it.args) == 1:
        return dimension(it.args[0], bindings)
    return None


def doubling(node, known):
    if isinstance(node, ast.AugAssign) and name(node.target) in known:
        key = name(node.target)
        if isinstance(node.op, ast.Add) and name(node.value) == key:
            return key
        if isinstance(node.op, ast.Mult) and (integer(node.value) or 0) >= 2:
            return key
    if isinstance(node, ast.Assign) and len(node.targets) == 1 and name(node.targets[0]) in known:
        key = name(node.targets[0])
        value = node.value
        if isinstance(value, ast.BinOp):
            if isinstance(value.op, ast.Add) and name(value.left) == key and name(value.right) == key:
                return key
            if isinstance(value.op, ast.Mult) and ((name(value.left) == key and (integer(value.right) or 0) >= 2)
                                                 or (name(value.right) == key and (integer(value.left) or 0) >= 2)):
                return key
    return None


def allocation_finding(path, node, symbol, dim, family, message):
    row = report(path, node, symbol, dim, RULE, family, [node.lineno], message)
    row["source"] = "python-space"
    row["growth"].update(operation="allocate", resource="memory", reviewRequired=True)
    row["confirm"] = "Replace or bound the allocation; require both work and peak-memory evidence for an exception."
    return row


def space_findings(path, tree):
    global_imports = itertools_names(list(owned(tree.body)))
    for scope in [tree, *(n for n in ast.walk(tree) if isinstance(n, (*FUNCTIONS, ast.ClassDef)))]:
        nodes = list(owned(scope.body))
        params = parameters(scope) if isinstance(scope, FUNCTIONS) else ()
        bindings = aliases(nodes, scope.body, params)
        local_modules, local_functions = itertools_names(nodes)
        modules = global_imports[0] | local_modules
        functions = {**global_imports[1], **local_functions}
        symbol = getattr(scope, "name", "<module>")
        for node in nodes:
            risk = materialization(node, bindings, modules, functions)
            if risk:
                dim, family = risk
                yield allocation_finding(path, node, symbol, dim, family,
                    "Materialized sequence can require superpolynomial storage slots. Streaming or compact state representation may avoid the allocation.")
        # Direct full loops over a known nonempty local sequence; branchy
        # updates, aliasing and unknown calls are intentionally not proven.
        known = set()
        for stmt in scope.body:
            if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and name(stmt.targets[0]) not in params and sequence(stmt.value):
                if name(stmt.targets[0]):
                    known.add(name(stmt.targets[0]))
                continue
            if isinstance(stmt, ast.For) and not stmt.orelse and known:
                dim = loop_dimension(stmt, bindings)
                if dim and len(stmt.body) == 1 and doubling(stmt.body[0], known):
                    yield allocation_finding(path, stmt, symbol, dim, "exponential",
                        "A nonempty sequence doubles or multiplies its length on each input-sized loop iteration.")
            # Don't carry a sequence identity across an unmodeled statement.
            known.clear()


def annotate_stack(models):
    for model in models:
        if model.get("status") not in {"SOLVED_MODEL", "UNSUPPORTED_ORDER"} or model.get("cacheKind"):
            continue
        terms = model.get("terms", [])
        if not terms:
            continue
        linear = any(t["kind"] == "additive" for t in terms)
        model["spaceOrder"] = "O(n) stack frames" if linear else "O(log n) stack frames"
        model["spaceBasis"] = "Sequential scalar recursion in the extracted subset; no retained subtree, byte-size or output-size claim."
