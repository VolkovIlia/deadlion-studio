"""Inventory newly added pytest definitions without importing repository code."""
import ast
import base64
import json
import resource
import symtable
import sys


FUNCTION = (ast.FunctionDef, ast.AsyncFunctionDef)


def global_references(table):
    for symbol in table.get_symbols():
        if symbol.is_global():
            yield symbol.get_name()
    for child in table.get_children():
        yield from global_references(child)


def literal(expr):
    if any(isinstance(part, ast.Call) for part in ast.walk(expr)):
        return False
    try:
        ast.literal_eval(expr)
        return True
    except (ValueError, TypeError):
        return False


def marker(decorator):
    target = decorator.func if isinstance(decorator, ast.Call) else decorator
    if not isinstance(target, ast.Attribute) or not isinstance(target.value, ast.Attribute):
        return False
    if ast.dump(target.value) != ast.dump(ast.parse('pytest.mark', mode='eval').body):
        return False
    if target.attr == 'asyncio':
        return target is decorator
    if target.attr != 'parametrize' or target is decorator or len(decorator.args) != 2:
        return False
    return (all(literal(arg) for arg in decorator.args) and
            all(kw.arg == 'ids' and literal(kw.value) for kw in decorator.keywords))


def safe_definition(node):
    # Defaults, annotations and decorators can execute while pytest imports a file.
    if not all(map(marker, node.decorator_list)) or getattr(node, 'type_params', []):
        return False
    annotations = [arg.annotation for arg in ast.walk(node.args) if isinstance(arg, ast.arg)]
    if any(a and not isinstance(a, (ast.Name, ast.Constant)) for a in [*annotations, node.returns]):
        return False
    return all(literal(arg) for arg in [*node.args.defaults, *node.args.kw_defaults] if arg)


def test_class(node, prior):
    if not node.name.startswith('Test') or node.bases or node.keywords or getattr(node, 'type_params', []):
        return False
    if not node.decorator_list:
        return True
    # An existing asyncio marker can stay in place when adding a test method.
    # New classes and arbitrary class decorators have collection-time effects.
    return (isinstance(prior, ast.ClassDef) and len(node.decorator_list) == 1
            and len(prior.decorator_list) == 1 and isinstance(node.decorator_list[0], ast.Attribute)
            and marker(node.decorator_list[0])
            and ast.dump(node.decorator_list[0]) == ast.dump(prior.decorator_list[0]))


def assertions(node):
    return [[p.lineno, p.col_offset, p.end_lineno, p.end_col_offset]
            for p in ast.walk(node) if isinstance(p, ast.Assert)]


def strip_added(old, new, prefix, table, added, replaced=None):
    # Removing the additions later would hide a change to __doc__ at import.
    if ast.get_docstring(ast.Module(body=old, type_ignores=[]), clean=False) != \
            ast.get_docstring(ast.Module(body=new, type_ignores=[]), clean=False):
        raise ValueError(f'displaced original docstring: {prefix}')
    names = set(table.get_identifiers()) if table else set()
    if table and table.get_type() == 'module':
        names.update(global_references(table))
    original = {part.name: part for part in old if isinstance(part, (*FUNCTION, ast.ClassDef))}
    retained = []
    seen = set()
    for part in new:
        top_level = isinstance(part, FUNCTION) and part.name.startswith('test_') and \
            table is not None and table.get_type() == 'module'
        if top_level and part.name in seen:
            raise ValueError(f'duplicate test definition: {prefix}::{part.name}')
        if top_level:
            seen.add(part.name)
        if isinstance(part, FUNCTION) and part.name.startswith('test_') and part.name not in original:
            key = prefix + '::' + part.name
            if part.name in names or key in added or not safe_definition(part):
                raise ValueError(f'unsupported or shadowed test definition: {key}')
            added[key] = assertions(part)
        elif (replaced is not None and top_level
              and isinstance(original.get(part.name), FUNCTION)
              and ast.dump(part.args) == ast.dump(original[part.name].args)
              and ast.dump(part) != ast.dump(original[part.name])
              and safe_definition(part)):
            # A named rewrite keeps the node identity and its fixtures; it stays
            # in the body and is compared separately from the rest of the file.
            replaced[prefix + '::' + part.name] = assertions(part)
            retained.append(part)
        elif isinstance(part, ast.ClassDef) and test_class(part, original.get(part.name)):
            key = prefix + '::' + part.name
            prior = original.get(part.name)
            if isinstance(prior, ast.ClassDef):
                scope = next(child for child in table.get_children() if child.get_lineno() == prior.lineno
                             and child.get_name() == prior.name)
                part.body = strip_added(prior.body, part.body, key, scope, added)
                retained.append(part)
            elif not prior and part.name not in names:
                strip_new_class(part, key, added)
            else:
                retained.append(part)
        else:
            retained.append(part)
    return retained


def strip_new_class(part, key, added):
    if any(name.startswith(key + '::') for name in added):
        raise ValueError(f'duplicate test class: {key}')
    body = part.body[1:] if ast.get_docstring(part) is not None else part.body
    if not body or any(not isinstance(item, FUNCTION) for item in body):
        raise ValueError(f'new class contains more than test methods: {key}')
    if strip_added([], body, key, None, added):
        raise ValueError(f'new class contains non-test definitions: {key}')


def strip_new_module_prologue(module):
    """New modules may document their tests and import pytest for allowed markers.

    Import the code under test inside the test call: arbitrary module imports,
    assignments, helpers and other collection-time setup are not evidence.
    """
    if ast.get_docstring(module) is not None:
        del module.body[0]
    if module.body and isinstance(module.body[0], ast.Import):
        names = module.body[0].names
        if len(names) == 1 and names[0].name == 'pytest' and names[0].asname is None:
            del module.body[0]


def inventory(path, before, after):
    old = ast.parse(before or b'', path)
    new = ast.parse(after, path)
    if before is None:
        strip_new_module_prologue(new)
    if any(isinstance(node, ast.alias) and node.name == '*' for node in ast.walk(old)):
        raise ValueError(f'cannot establish original wildcard bindings: {path}')
    scope = symtable.symtable(before or b'', path, 'exec')
    added, replaced = {}, {}
    new.body = strip_added(old.body, new.body, path, scope, added, replaced)
    if replaced and not added:
        raise ValueError(f'{path}: revision must only add new test definitions')
    if not (added or replaced):
        raise ValueError(f'{path}: revision must only add new test definitions')
    def remainder(module):
        body = [part for part in module.body if not (
            isinstance(part, FUNCTION) and f'{path}::{part.name}' in replaced)]
        return ast.dump(ast.Module(body=body, type_ignores=module.type_ignores))
    if remainder(old) != remainder(new):
        raise ValueError(f'{path}: revision must only add new test definitions')
    return added, replaced



def node_assertions(source, node):
    body = ast.parse(source).body
    for part in node.split("::")[1:]:
        name = part.split("[", 1)[0]
        definitions = [item for item in body if isinstance(item, (*FUNCTION, ast.ClassDef))
                       and item.name == name]
        if len(definitions) != 1:
            return None
        definition = definitions[0]
        body = definition.body
    return [ast.dump(item) for item in ast.walk(definition) if isinstance(item, ast.Assert)]


def main():
    found = {'added': {}, 'replaced': {}}
    for path, before, after, *proof in json.load(sys.stdin):
        original = None if before is None else base64.b64decode(before)
        candidate = base64.b64decode(after)
        if sys.argv[1:] == ['--assertions']:
            for node in proof[0]:
                prior = node_assertions(original, node)
                if not prior or prior != node_assertions(candidate, node):
                    raise ValueError(f'Accepted negative control assertions changed: {node}')
            continue
        if sys.argv[1:] == ['--preserve']:
            if original is None:
                raise ValueError(f'missing historical oracle: {path}')
            if ast.dump(ast.parse(original, path)) != ast.dump(ast.parse(candidate, path)):
                _, replaced = inventory(path, original, candidate)
                if not set(replaced).issubset(proof[0] if proof else []):
                    raise ValueError(f'final oracle rewrites historical test definitions: {path}')
            continue
        added, replaced = inventory(path, original, candidate)
        found['added'].update(added)
        found['replaced'].update(replaced)
    json.dump(found, sys.stdout)


if __name__ == '__main__':
    try:
        limit = resource.getrlimit(resource.RLIMIT_AS)[0]
        maximum = min(384 << 20, limit) if limit != resource.RLIM_INFINITY else 384 << 20
        resource.setrlimit(resource.RLIMIT_AS, (maximum, maximum))
        main()
    except (SyntaxError, ValueError, RecursionError) as err:
        sys.exit(str(err))
