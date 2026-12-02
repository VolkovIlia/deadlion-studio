"""Symbolic work recurrences for an explicitly restricted Python AST subset.

The solver solves the extracted *model*, not arbitrary Python runtime cost.
No source execution, dynamic dispatch inference or positive gate clearance.
The unit model counts scalar operations and local loop iterations; integer
bit complexity, caching, allocation, stack bytes and external effects are
outside it. Unrecognized recursion is reported as unsupported.
"""
import ast
from collections import Counter
from fractions import Fraction

from complexity import FUNCTIONS, MAX_NODES, integer, name, owned, recursive

MAX_TERMS = 64
MAX_DEGREE = 8
MAX_CONSTANT = 64
RULE = "dl-py-symbolic-superpolynomial"
ASSUMPTIONS = [
    "nonnegative integer input, scalar unit-cost operations and builtin range",
    "direct calls resolve to the same uncached function; no rebinding",
    "base branch returns in constant work; each recursive body follows the extracted path",
    "model excludes integer bit complexity, memory and effects outside the supported subset",
]


class Unsupported(ValueError):
    pass


def require(condition, reason):
    if not condition:
        raise Unsupported(reason)


def param_signature(fn):
    args = fn.args
    positional = [*args.posonlyargs, *args.args]
    require(isinstance(fn, ast.FunctionDef) and len(positional) == 1 and
            not (args.vararg or args.kwarg or args.kwonlyargs or args.defaults or fn.decorator_list),
            "requires one undecorated synchronous positional input")
    return positional[0].arg


def base_guard(fn, dim):
    require(len(fn.body) >= 2, "missing base guard and recursive body")
    guard = fn.body[0]
    require(isinstance(guard, ast.If) and not guard.orelse and len(guard.body) == 1
            and isinstance(guard.body[0], ast.Return), "requires an initial returning base guard")
    test = guard.test
    require(isinstance(test, ast.Compare) and len(test.ops) == 1 and
            isinstance(test.ops[0], (ast.Lt, ast.LtE)) and name(test.left) == dim,
            "unsupported base comparison")
    bound = integer(test.comparators[0])
    require(bound is not None, "nonconstant base threshold")
    threshold = bound - int(isinstance(test.ops[0], ast.Lt))
    require(0 <= threshold <= MAX_CONSTANT, "base threshold outside supported model")
    return guard.body[0].value, threshold


def shrink(arg, dim):
    require(isinstance(arg, ast.BinOp) and name(arg.left) == dim,
            "recursive argument must be n-k or n//b")
    k = integer(arg.right)
    require(k is not None and 1 <= k <= MAX_CONSTANT, "unsupported recursive step")
    if isinstance(arg.op, ast.Sub):
        return "additive", k
    if isinstance(arg.op, ast.FloorDiv) and k >= 2:
        return "divide", k
    raise Unsupported("recursive input does not have a supported strict decrease")


class Model:
    def __init__(self, fn, dim):
        self.fn, self.dim = fn, dim
        self.terms = Counter()
        self.toll = 0

    def expr(self, node, degree, allow_calls=True):
        if node is None or isinstance(node, ast.Name):
            return
        if isinstance(node, ast.Constant):
            require(type(node.value) in (int, bool, type(None)), "non-scalar literal")
            return
        if isinstance(node, ast.BinOp):
            require(isinstance(node.op, (ast.Add, ast.Sub, ast.Mult, ast.FloorDiv, ast.Mod)),
                    "unsupported scalar operator")
            self.expr(node.left, degree, allow_calls)
            self.expr(node.right, degree, allow_calls)
            return
        if isinstance(node, ast.UnaryOp):
            require(isinstance(node.op, (ast.UAdd, ast.USub)), "unsupported unary operator")
            self.expr(node.operand, degree, allow_calls)
            return
        if isinstance(node, ast.Call):
            require(allow_calls and name(node.func) == self.fn.name and
                    len(node.args) == 1 and not node.keywords, "unresolved or unsupported call")
            kind, k = shrink(node.args[0], self.dim)
            self.terms[(kind, k, degree)] += 1
            require(sum(self.terms.values()) <= MAX_TERMS, "recurrence term limit exceeded")
            return
        raise Unsupported("unsupported expression: " + type(node).__name__)

    def target(self, node):
        require(isinstance(node, ast.Name) and node.id not in {self.dim, self.fn.name, "range"},
                "mutation of input, recursive binding, range or non-scalar target")

    def block(self, body, degree=0, top=False):
        require(degree <= MAX_DEGREE, "loop nesting limit exceeded")
        self.toll = max(self.toll, degree)
        for index, stmt in enumerate(body):
            if isinstance(stmt, ast.Return):
                require(top and index == len(body) - 1, "unsupported early return")
                self.expr(stmt.value, degree)
            elif isinstance(stmt, ast.Assign):
                require(len(stmt.targets) == 1, "multiple assignment targets")
                self.target(stmt.targets[0])
                self.expr(stmt.value, degree)
            elif isinstance(stmt, ast.AugAssign):
                self.target(stmt.target)
                require(isinstance(stmt.op, (ast.Add, ast.Sub, ast.Mult)), "unsupported assignment operator")
                self.expr(stmt.value, degree)
            elif isinstance(stmt, ast.Expr):
                self.expr(stmt.value, degree)
            elif isinstance(stmt, ast.Pass):
                continue
            elif isinstance(stmt, ast.For):
                self.target(stmt.target)
                it = stmt.iter
                require(not stmt.orelse and isinstance(it, ast.Call) and name(it.func) == "range"
                        and not it.keywords and len(it.args) == 1 and name(it.args[0]) == self.dim,
                        "requires a full range(n) loop")
                self.block(stmt.body, degree + 1)
            else:
                raise Unsupported("unsupported control flow: " + type(stmt).__name__)


def polynomial(degree, log=False):
    if degree == 0:
        return "Theta(log n)" if log else "Theta(1)"
    factor = "n" if degree == 1 else f"n^{degree}"
    return f"Theta({factor}{' log n' if log else ''})"


def solve(terms, toll):
    """Solve positive normalized recurrences using integer/rational comparisons.

    terms: Counter[(kind, shrink constant, multiplicity degree)] -> coefficient.
    Returns a model-level order or a conservative superpolynomial risk.
    """
    require(bool(terms) and 0 <= toll <= MAX_DEGREE, "invalid recurrence")
    kinds = {kind for kind, _, _ in terms}
    total = sum(terms.values())
    variable = any(degree > 0 for _, _, degree in terms)
    if kinds == {"additive"}:
        if variable:
            if len(terms) == 1 and terms.get(("additive", 1, 1)) == 1:
                return "factorial", "Theta(n!)", True, "positive n-fold decrement recurrence"
            return "superexponential", "2^Theta(n log n)", True, "polynomial branching at additive depth"
        if total == 1:
            return "polynomial", polynomial(toll + 1), False, "sum of polynomial toll over additive depth"
        if len(terms) == 1:
            (_, k, _), a = next(iter(terms.items()))
            order = f"Theta({a}^n)" if k == 1 else f"Theta(({a}^(1/{k}))^n)"
            return "exponential", order, True, "constant branching at additive depth"
        return "exponential", "Theta(r^n), sum(a_k*r^(-k))=1, r>1", True, "positive linear characteristic recurrence"
    if kinds == {"divide"}:
        if variable:
            return "quasipolynomial", "2^Theta((log n)^2)", True, "polynomial branching at logarithmic depth"
        # Akra-Bazzi exponent p satisfies sum(a_i / b_i**p) = 1.
        # Compare p to integer toll degree exactly, never by floating rounding.
        weight = sum((Fraction(a, b**toll) for (_, b, _), a in terms.items()), Fraction())
        if weight < 1:
            order = polynomial(toll)
        elif weight == 1:
            order = polynomial(toll, log=True)
        else:
            divisors = {b for _, b, _ in terms}
            if len(divisors) == 1:
                b = next(iter(divisors))
                power, exponent = 1, 0
                while power < total:
                    power *= b
                    exponent += 1
                order = polynomial(exponent) if power == total else f"Theta(n^log_{b}({total}))"
            else:
                order = "Theta(n^p), sum(a_i/b_i^p)=1"
        return "polynomial", order, False, "Master/Akra-Bazzi positive recurrence"
    # Mixed additive and divide calls with positive multiplicity are not
    # collapsed into a Master-theorem case. A repeated positive divide term
    # alongside an additive chain warrants a superpolynomial investigation.
    return "mixed", "superpolynomial risk (exact order unsupported)", True, "mixed shrinking recurrence"


def formula(terms, toll):
    parts = []
    for (kind, k, degree), a in sorted(terms.items()):
        multiplicity = "*".join(([str(a)] if a != 1 else []) +
                                (["n" if degree == 1 else f"n^{degree}"] if degree else []))
        arg = f"n-{k}" if kind == "additive" else f"floor(n/{k})"
        parts.append((multiplicity + "*" if multiplicity else "") + f"T({arg})")
    return "T(n) = " + " + ".join(parts + [polynomial(toll)])


def extract(fn):
    dim = param_signature(fn)
    base, threshold = base_guard(fn, dim)
    model = Model(fn, dim)
    model.expr(base, 0, allow_calls=False)
    require(isinstance(fn.body[-1], ast.Return), "recursive body must end in return")
    model.block(fn.body[1:], top=True)
    family, order, risk, derivation = solve(model.terms, model.toll)
    return dict(status="SOLVED_MODEL" if family != "mixed" else "UNSUPPORTED_ORDER",
                dimension=dim, family=family, order=order, reviewRequired=risk,
                recurrence=formula(model.terms, model.toll), baseThreshold=threshold,
                tollDegree=model.toll, derivation=derivation, assumptions=ASSUMPTIONS,
                terms=[dict(kind=k, shrink=b, multiplicityDegree=d, coefficient=a)
                       for (k,b,d),a in sorted(model.terms.items())])


def models(path, source):
    tree = ast.parse(source, filename=str(path))
    nodes = list(ast.walk(tree))
    if len(nodes) > MAX_NODES:
        raise ValueError(f"symbolic recurrence AST node limit at {path}")
    for fn in (node for node in nodes if isinstance(node, FUNCTIONS)):
        if not any(isinstance(n, ast.Call) and recursive(fn, n) for n in owned(fn.body)):
            continue
        row = dict(file=str(path), symbol=fn.name, line=fn.lineno, column=fn.col_offset+1)
        try:
            row.update(extract(fn))
        except Unsupported as exc:
            row.update(status="UNSUPPORTED", reason=str(exc), reviewRequired=False)
        yield row


def add_witnesses(path, source, diagnostics):
    """Attach solved models to existing same-site witnesses, or create a new risk."""
    from pathlib import Path
    from memo_bounds import apply_proofs
    from space_bounds import annotate_stack, space_findings
    tree = ast.parse(source, filename=str(path))
    result = apply_proofs(path, tree, diagnostics, list(models(path, source)))
    annotate_stack(result)
    diagnostics.extend(space_findings(path, tree))
    if not any(model["reviewRequired"] for model in result):
        return result
    resolved = Path(path).resolve()
    index = {}
    for d in diagnostics:
        growth = d.get("growth", {})
        if d.get("source") == "python-complexity" and growth.get("reviewRequired") and Path(d["file"]).resolve() == resolved:
            index.setdefault((d.get("line"), d.get("symbol"), growth.get("dimension")), []).append(d)
    for model in result:
        if not model["reviewRequired"]:
            continue
        same = index.get((model["line"], model["symbol"], model["dimension"]), ())
        summary = {k: model[k] for k in ("status", "family", "order", "recurrence")}
        if same:
            for finding in same:
                finding["growth"]["symbolic"] = summary
                finding["explanation"] += " Model: " + model["recurrence"] + "; " + model["order"] + "."
            continue
        dim = model["dimension"]
        diagnostics.append(dict(
            source="python-symbolic", file=str(path), symbol=model["symbol"], line=model["line"],
            range=dict(startLine=model["line"], startColumn=model["column"], endLine=model["line"],
                       endColumn=model["column"]+1, unit="UTF-8 byte"),
            rule=RULE, category="algorithmic", severity="ERROR", confidence="heuristic",
            growth=dict(operation="branching-recursion", boundary="input", dimension=dim,
                        collection=dim, family=model["family"], reviewRequired=True, symbolic=summary),
            explanation="Conditional symbolic work recurrence: " + model["recurrence"] + "; " + model["order"],
            confirm="Replace the high-growth path or obtain explicitly approved bounded-workload evidence."))
    return result
