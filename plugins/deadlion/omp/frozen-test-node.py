"""Recognize one original plain pytest definition, without importing the checkout."""
import ast
import hashlib
import resource
import sys


def original(path, pin, name):
    with open(path, 'rb') as module:
        source = module.read((2 << 20) + 1)
    if len(source) > 2 << 20 or hashlib.sha256(source).hexdigest() != pin:
        return False
    definitions = [node for node in ast.parse(source).body
                   if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == name]
    return len(definitions) == 1 and not definitions[0].decorator_list


if __name__ == '__main__':
    limit = resource.getrlimit(resource.RLIMIT_AS)[0]
    budget = min(384 << 20, limit) if limit != resource.RLIM_INFINITY else 384 << 20
    resource.setrlimit(resource.RLIMIT_AS, (budget, budget))
    sys.exit(not original(*sys.argv[1:]))
