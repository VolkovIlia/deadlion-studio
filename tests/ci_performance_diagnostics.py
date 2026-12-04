"""Run every repository diagnostic without splitting a statically resolvable Python call graph."""
import ast
from collections import defaultdict
from pathlib import Path
import runpy
import subprocess
import sys
import tokenize

SCRIPTS = Path(__file__).resolve().parents[1] / 'plugins/deadlion/skills/performance/scripts'
sys.path.insert(0, str(SCRIPTS))
from complexity_graph import MAX_BYTES, MAX_FILES, MAX_NODES, components, import_bindings, module_names
sys.path.pop(0)


def python_batches(root, paths, limit=MAX_FILES):
    sizes = {p: p.stat().st_size for p in paths}
    if len(paths) <= limit and sum(sizes.values()) <= MAX_BYTES:
        return [paths]
    modules = defaultdict(set)
    for p in paths:
        for name in module_names(root, p):
            modules[name].add(p)
    graph = {p: set() for p in paths}
    for p in paths:
        if p.resolve() != p or sizes[p] > MAX_BYTES:
            raise ValueError(f'Unavailable or oversized Python input: {p}')
        with tokenize.open(p) as stream:
            tree = ast.parse(stream.read(), filename=str(p))
        if sum(1 for _ in ast.walk(tree)) > MAX_NODES:
            raise ValueError(f'Python AST exceeds analysis limit: {p}')
        names = module_names(root, p)
        aliases, imports = import_bindings(tree, names[-1] if names else '', p.name == '__init__.py')
        # Keep ambiguous module definitions together too: cropping context must not turn one into a unique target.
        for name in set(names) | set(aliases.values()) | {mod for mod, _ in imports.values()}:
            for target in modules.get(name, ()):
                graph[p].add(target)
                graph[target].add(p)
    batches, used = [[]], 0
    for group in components(graph):
        size = sum(sizes[p] for p in group)
        if len(group) > limit or size > MAX_BYTES:
            raise ValueError(f'Connected Python context exceeds analyzer budget: {group[0]} ({len(group)} files, {size} bytes)')
        if len(batches[-1]) + len(group) > limit or used + size > MAX_BYTES:
            batches.append([])
            used = 0
        batches[-1].extend(group)
        used += size
    return batches


def main():
    analyzer = SCRIPTS / 'dl-analyze'
    api = runpy.run_path(str(analyzer))
    paths = sorted({p for p in api['git_paths']('ls-files', '--cached', '--others', '--exclude-standard')
                    if p.is_file() and p.suffix in api['SUFFIXES']})
    root = Path.cwd()
    batches = python_batches(root, [root / p for p in paths if p.suffix == '.py'])
    batches[0].extend(root / p for p in paths if p.suffix != '.py')
    for batch in batches:
        if batch:
            subprocess.run([analyzer, '--deep', '--json', '--', *(p.relative_to(root) for p in batch)], check=True)


if __name__ == '__main__':
    main()
