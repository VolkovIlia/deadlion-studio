"""Bounded interprocedural Python growth witnesses; no candidate execution.

Nodes are (resolved function, formal parameter). Edges carry identity,
additive progress or constant integer division. A branching path through an
undivided additive circuit triggers review, not proof. Dynamic calls remain unresolved.
"""
import ast
import os
from collections import defaultdict
from pathlib import Path
import subprocess
import shutil
import tokenize

from complexity import (FUNCTIONS, MAX_NODES, PreferredPath, aliases, best, integer, name, owned,
                        parameters, report, step, suite)

MAX_FILES = 256
MAX_BYTES = 4 << 20
MAX_VERTICES = 8192
MAX_EDGES = 32768
MAX_WORK = 2_000_000
RULE = "dl-py-interprocedural-branching"


def components(graph):
    """Iterative Kosaraju; linear in vertices plus edges, no recursion depth."""
    reverse = defaultdict(list)
    for vertex, targets in graph.items():
        for target in targets:
            reverse[target].append(vertex)
    seen, order = set(), []
    for start in graph:
        if start in seen:
            continue
        seen.add(start)
        stack = [(start, iter(graph[start]))]
        while stack:
            vertex, children = stack[-1]
            target = next(children, None)
            if target is None:
                order.append(vertex)
                stack.pop()
            elif target not in seen:
                seen.add(target)
                stack.append((target, iter(graph[target])))
    seen.clear()
    for start in reversed(order):
        if start in seen:
            continue
        group, pending = [], [start]
        seen.add(start)
        while pending:
            vertex = pending.pop()
            group.append(vertex)
            for target in reverse[vertex]:
                if target not in seen:
                    seen.add(target)
                    pending.append(target)
        yield sorted(group)


def context(root, requested):
    root, requested = Path(root).resolve(), {Path(p).resolve() for p in requested}
    paths, incomplete = set(requested), set()
    probe = (subprocess.run(["git", "-C", str(root), "rev-parse", "--show-toplevel"],
                            capture_output=True, text=True, timeout=3) if shutil.which("git") else None)
    if probe is not None and probe.returncode == 0 and all(p.is_relative_to(Path(probe.stdout.strip()).resolve()) for p in requested):
        root = Path(probe.stdout.strip()).resolve()
        listing = subprocess.check_output(["git", "-C", str(root), "ls-files", "-z",
                                           "--cached", "--others", "--exclude-standard", "--", "*.py"], timeout=3)
        paths.update(root / os.fsdecode(p) for p in listing.split(b"\0") if p)
    else:
        incomplete.add("explicit inputs only; no Git project context")
    sources, total, examined = {}, 0, 0
    for path in sorted(paths, key=lambda p: (p not in requested, str(p))):
        if not path.is_file() or path.resolve() != path:
            if path in requested:
                raise ValueError(f"unavailable Python complexity input: {path}")
            incomplete.add("unavailable or symlinked context file")
            continue
        size = path.stat().st_size
        if examined >= MAX_FILES or total + size > MAX_BYTES:
            if path in requested:
                raise ValueError("requested Python complexity context exceeds resource limits (file count or source bytes)")
            incomplete.add("context file-count limit" if examined >= MAX_FILES else "context byte limit")
            continue
        total += size
        examined += 1
        try:
            # tokenize.open honors PEP 263 source encoding.
            with tokenize.open(path) as stream:
                tree = ast.parse(stream.read(), filename=str(path))
            if sum(1 for _ in ast.walk(tree)) > MAX_NODES:
                raise ValueError("Python complexity AST node limit exceeded")
        except (SyntaxError, UnicodeError, ValueError, RecursionError) as exc:
            if path in requested:
                raise
            incomplete.add(str(exc) if str(exc) == "Python complexity AST node limit exceeded"
                           else "unparseable context file")
            continue
        sources[path] = tree
    return root, requested, sources, sorted(incomplete)


def module_names(root, path):
    try:
        relative = path.relative_to(root)
    except ValueError:
        return ()
    parts = list(relative.with_suffix("").parts)
    if parts[-1] == "__init__":
        parts.pop()
    result = [".".join(parts)]
    if parts and parts[0] == "src":
        result.append(".".join(parts[1:]))
    return tuple(filter(None, result))


def import_bindings(tree, module, is_package):
    """Resolve explicit imports only; star imports/dynamic dispatch are not guessed."""
    modules, functions = {}, {}
    for node in tree.body:
        if isinstance(node, ast.Import):
            for item in node.names:
                if item.asname or "." not in item.name:
                    modules[item.asname or item.name] = item.name
        elif isinstance(node, ast.ImportFrom):
            target = node.module or ""
            if node.level:
                package = module.split(".") if is_package else module.split(".")[:-1]
                if node.level > len(package):
                    continue
                target = ".".join(package[:len(package) - node.level + 1] +
                                  ([target] if target else []))
            for item in node.names:
                if item.name != "*":
                    functions[item.asname or item.name] = (target, item.name)
    return modules, functions


def unique_index(rows):
    result = defaultdict(list)
    for key, value in rows:
        result[key].append(value)
    return {key: items[0] for key, items in result.items() if len(items) == 1}


def function_table(root, sources):
    rows, modules = {}, []
    for path, tree in sources.items():
        for module in module_names(root, path):
            modules.append((module, path))
        for node in tree.body:
            if isinstance(node, FUNCTIONS):
                rows[(path, "", node.name, node.lineno)] = node
            elif isinstance(node, ast.ClassDef):
                for method in node.body:
                    if isinstance(method, FUNCTIONS):
                        rows[(path, node.name, method.name, method.lineno)] = method
    lookup = unique_index((key[:3], key) for key in rows)
    return rows, lookup, unique_index(modules)


def local_names(fn, nodes):
    result = set(parameters(fn))
    for node in nodes:
        if isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
            result.add(node.id)
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            result.update(a.asname or a.name.split(".")[0] for a in node.names)
    result.update(node.name for node in fn.body if isinstance(node, (*FUNCTIONS, ast.ClassDef)))
    return result


def resolved_call(owner, fn, call, local, bindings, imported, lookup, modules):
    path, cls, _, _ = owner
    target = call.func
    direct = name(target)
    alias = bindings.get(direct)
    if isinstance(alias, (ast.Name, ast.Attribute)) and alias.lineno < call.lineno:
        direct = name(alias)
        target = alias
    module_aliases, from_imports = imported
    if direct and direct not in local:
        found = lookup.get((path, "", direct))
        if found:
            return found, False
        module, symbol = from_imports.get(direct, ("", ""))
        return lookup.get((modules.get(module), "", symbol)), False
    if isinstance(target, ast.Attribute):
        receiver = name(target.value)
        formal = parameters(fn)
        if cls and formal and formal[0] in {"self", "cls"} and receiver == formal[0]:
            return lookup.get((path, cls, target.attr)), True
        if receiver not in local:
            return lookup.get((modules.get(module_aliases.get(receiver)), "", target.attr)), False
    return None, False


def argument_map(fn, call, method):
    formals = [a.arg for a in (*fn.args.posonlyargs, *fn.args.args)]
    if method:
        formals = formals[1:]
    if any(isinstance(a, ast.Starred) for a in call.args) or any(k.arg is None for k in call.keywords):
        return {}
    result = dict(zip(formals, call.args))
    result.update({k.arg: k.value for k in call.keywords if k.arg in parameters(fn)})
    return result


def transition(arg, params):
    source = name(arg.left if isinstance(arg, ast.BinOp) else
                  arg.value if isinstance(arg, ast.Subscript) else arg)
    if source in params:
        if isinstance(arg, ast.Name):
            return source, "same"
        if step(arg, source):
            return source, "add"
        if (isinstance(arg, ast.BinOp) and isinstance(arg.op, ast.FloorDiv)
                and (integer(arg.right) or 0) >= 2):
            return source, "divide"
    return None, None


def edges_for(root, sources, rows, lookup, modules, coverage=None):
    graph = {}
    edges = defaultdict(list)
    work = edge_count = 0
    imported_by_path = {}
    for path, tree in sources.items():
        names = module_names(root, path)
        imported_by_path[path] = import_bindings(tree, names[-1] if names else "", path.name == "__init__.py")
    for owner, fn in rows.items():
        params = parameters(fn)
        nodes = list(owned(fn.body))
        for param in params:
            graph[(owner, param)] = set()
        if len(graph) > MAX_VERTICES:
            raise ValueError("Python complexity call graph exceeds vertex limit")
        local = local_names(fn, nodes)
        bindings = aliases(nodes, fn.body, params)
        path = owner[0]
        imported = imported_by_path[path]
        for call in (n for n in nodes if isinstance(n, ast.Call)):
            callee, method = resolved_call(owner, fn, call, local, bindings, imported, lookup, modules)
            if callee is None:
                if coverage is not None:
                    coverage["unresolvedCalls"] += 1
                continue
            if coverage is not None:
                coverage["resolvedCalls"] += 1
            actual = argument_map(rows[callee], call, method)
            if coverage is not None and not actual and parameters(rows[callee]):
                coverage["unsupportedArgumentMaps"] += 1
            work += len(actual) * len(params)
            if work > MAX_WORK:
                raise ValueError("Python complexity call graph exceeds analysis work limit")
            spelled = call.func.attr if method and isinstance(call.func, ast.Attribute) else name(call.func)
            for target, arg in actual.items():
                source, mode = transition(arg, params)
                if mode is None:
                    if coverage is not None and not isinstance(arg, ast.Constant):
                        coverage["unsupportedTransitions"] += 1
                    continue
                edges[(owner, source)].append(((callee, target), call, mode, spelled != rows[callee].name))
                edge_count += 1
                if edge_count > MAX_EDGES:
                    raise ValueError("Python complexity call graph exceeds edge limit")
    for start, links in edges.items():
        graph[start].update(end for end, _, _, _ in links)
    return graph, edges


def additive_cycles(internal):
    """Every circuit made solely of halves and offsets still halves per round."""
    undivided = {v: {w for w, _, mode, _ in links if mode != "divide"} for v, links in internal.items()}
    result = {}
    for component in components(undivided):
        members = set(component)
        if any(mode == "add" and w in members for v in members for w, _, mode, _ in internal[v]):
            result.update(dict.fromkeys(component, component[0]))
    return result


def cycle_witness(body, vertex, links, cycles):
    if cycles is None:
        sites = {id(call) for _, call, _, _ in links}
    else:
        # A pair confined to dividing calls on a different branch isn't evidence.
        sites = {id(call): (call.lineno,) for _, call, _, _ in links}
        for end, call, mode, _ in links:
            if mode != "divide" and cycles.get(end) == cycles[vertex]:
                sites[id(call)] = PreferredPath((call.lineno,))
    path = best(*suite(body, sites))
    if path and len(path) >= 2 and (cycles is None or isinstance(path, PreferredPath)):
        return sorted(path)


def scan(root, requested, sources, coverage=None):
    rows, lookup, modules = function_table(root, sources)
    graph, edges = edges_for(root, sources, rows, lookup, modules, coverage)
    if coverage is not None:
        coverage.update(functions=len(rows), vertices=len(graph), edges=sum(map(len, graph.values())))
    work = 0
    for group in components(graph):
        members = set(group)
        internal = {v: [link for link in edges.get(v, ()) if link[0] in members] for v in group}
        if not any(mode == "add" for links in internal.values() for _, _, mode, _ in links):
            continue
        owners = {v[0] for v in group}
        # Existing direct-recursion pass handles the simple same-function case.
        if len(owners) == 1 and not any(alias for links in internal.values() for _, _, _, alias in links):
            continue
        paths = {owner[0] for owner in owners}
        if not paths.intersection(requested):
            continue
        mixed = any(mode == "divide" for links in internal.values() for _, _, mode, _ in links)
        cycles = additive_cycles(internal) if mixed else None
        for vertex, links in internal.items():
            owner, dim = vertex
            fn = rows[owner]
            if not links or (mixed and vertex not in cycles):
                continue
            work += sum(1 for _ in ast.walk(fn))
            if work > MAX_WORK:
                raise ValueError("Python complexity witness analysis exceeds work limit")
            witness = cycle_witness(fn.body, vertex, links, cycles)
            if not witness:
                continue
            row = report(owner[0], fn, ".".join(filter(None, owner[1:3])), dim, RULE,
                         "potentially-exponential-interprocedural", witness,
                         "A branching call path returns to the same input-state cycle containing additive progress. "
                         "Inspect the recurrence and all related functions; replace it or obtain bounded evidence.")
            row["source"] = "python-complexity-graph"
            row["growth"]["operation"] = "branching-recursion"
            row["related_files"] = list(map(str, sorted(paths)))
            row["callCycle"] = [{"file": str(key[0]), "symbol": ".".join(filter(None, key[1:3])),
                                 "line": key[3], "dimension": p} for key, p in group]
            yield row


def project_report(root, requested):
    root, requested, sources, reasons = context(root, requested)
    coverage = dict(resolvedCalls=0, unresolvedCalls=0, unsupportedArgumentMaps=0, unsupportedTransitions=0,
                    contextFiles=len(sources), contextTruncated=bool(reasons),
                    scope="explicit project bindings and supported parameter transitions only")
    findings = list(scan(root, requested, sources, coverage))
    coverage["incompleteReasons"] = reasons + [
        reason for field, reason in (("unresolvedCalls", "calls without a unique static project binding"),
                                     ("unsupportedArgumentMaps", "unsupported actual-to-formal argument mapping"),
                                     ("unsupportedTransitions", "unmodeled argument transition"))
        if coverage[field]]
    return findings, bool(reasons), coverage


def project_findings(root, requested):
    findings, truncated, _ = project_report(root, requested)
    return findings, truncated


def single_findings(path, source):
    path = Path(path).resolve()
    tree = ast.parse(source, filename=str(path))
    if sum(1 for _ in ast.walk(tree)) > MAX_NODES:
        raise ValueError("Python complexity AST node limit exceeded")
    return list(scan(path.parent, {path}, {path: tree}))
