"""Frozen, independently labeled native growth examples. Never execute candidate source.

selectSlot/undoSlot choose and restore one element of the remaining prefix;
emit records one permutation. Helpers are external; only direct work is labeled.
"""
from pathlib import Path
import json
import subprocess
import sys


LANGS = ('c', 'cpp', 'java', 'kt', 'go', 'js', 'ts')
OPS = {'branch': 'branching-recursion', 'powerset': 'enumerate',
       'permutation': 'enumerate', 'allocation': 'allocate'}


def procedure(lang, name, body):
    if lang == 'go':
        return f'package main\nfunc {name}(width int) {{\n{body}\n}}\n'
    if lang == 'kt':
        return f'fun {name}(width: Int) {{\n{body}\n}}\n'
    if lang in ('js', 'ts'):
        arg = 'width: number' if lang == 'ts' else 'width'
        return f'function {name}({arg}) {{\n{body}\n}}\n'
    code = f'void {name}(int width) {{\n{body}\n}}\n'
    return f'class Search {{\n{code}}}\n' if lang == 'java' else code


def loop(lang, bound, body):
    if lang == 'kt':
        return f'for (choice in 0 until {bound}) {{\n{body}\n}}'
    if lang == 'go':
        return f'for choice := 0; choice < {bound}; choice++ {{\n{body}\n}}'
    typ = 'let' if lang in ('js', 'ts') else 'int'
    return f'for ({typ} choice = 0; choice < {bound}; choice++) {{\n{body}\n}}'


# Eager backing storage, not just a sparse length declaration. Linear variants
# use identical allocation APIs. Lazy cases retain only a domain descriptor.
ALLOC = {'c': 'consume(calloc(1 << width, sizeof(char)));',
         'cpp': 'consume(new char[1 << width]);',
         'java': 'consume(new byte[1 << width]);',
         'kt': 'consume(ByteArray(1 shl width))',
         'go': 'consume(make([]byte, 0, 1 << width))',
         'js': 'consume(new Uint8Array(2 ** width));',
         'ts': 'consume(new Uint8Array(2 ** width));'}
LAZY = {'c': 'struct bounds iterator = {0, 1 << width};',
        'cpp': 'auto iterator = std::views::iota(0, 1 << width);',
        'java': 'var iterator = java.util.stream.IntStream.range(0, 1 << width);',
        'kt': 'val iterator = 0 until (1 shl width)',
        'go': 'iterator := Bounds{0, 1 << width}; _ = iterator',
        'js': 'const iterator = { first: 0, stop: 2 ** width };',
        'ts': 'const iterator = { first: 0, stop: 2 ** width };'}


def cases(lang):
    end = '' if lang in ('kt', 'go') else ';'
    stop = 'if (width < 3) { return }' if not end else 'if (width < 3) { return; }'
    first, second = 'descend(width - 1)' + end, 'descend(width - 2)' + end
    yield 'branch', 'both', True, procedure(lang, 'descend', '\n'.join((stop, first, second)))
    exclusive = f'if (width % 2 == 0) {{ {first} }} else {{ {second} }}'
    yield 'branch', 'exclusive', False, procedure(lang, 'descend', stop + '\n' + exclusive)
    yield 'branch', 'other_callee', False, procedure(lang, 'descend', '\n'.join((stop, first, second.replace('descend', 'emit'))))
    yield 'branch', 'local_not_parameter', False, procedure(lang, 'descend', stop + '\n' + local_count(lang) + '\n' +
        '\n'.join((first, second)).replace('width', 'fixed'))
    yield 'branch', 'local_sum', False, scalar_local_calls(lang)
    exp = '(1 shl width)' if lang == 'kt' else '(1 << width)'
    yield 'powerset', 'all_masks', True, procedure(lang, 'masks', loop(lang, exp, 'emit(choice)' + end))
    yield 'powerset', 'one_mask', False, procedure(lang, 'masks', 'emit' + exp + end)
    yield 'powerset', 'break', False, procedure(lang, 'masks', loop(lang, exp, 'emit(choice)' + end + '\nbreak' + end))
    select = '\n'.join(call + end for call in ('selectSlot(choice)', 'permute(width - 1)', 'undoSlot(choice)'))
    stop = 'if (width < 2) { emit(width)' + '; return' + end + ' }'
    yield 'permutation', 'remaining', True, procedure(lang, 'permute', stop + '\n' + loop(lang, 'width', select))
    yield 'permutation', 'one_choice', False, procedure(lang, 'permute', stop + '\n' + loop(lang, '1', select))
    yield 'permutation', 'early_exit', False, procedure(lang, 'permute', stop + '\n' + loop(lang, 'width', select + '\nbreak' + end))
    yield 'allocation', 'backed', True, procedure(lang, 'states', ALLOC[lang])
    linear = ALLOC[lang].replace('1 << width', 'width').replace('1 shl width', 'width').replace('2 ** width', 'width')
    yield 'allocation', 'linear', False, procedure(lang, 'states', linear)
    yield 'allocation', 'lazy', False, procedure(lang, 'states', LAZY[lang])


def scalar_local_calls(lang):
    body = 'if (width <= 0) { return 0; }\n' + local_count(lang) + '\nreturn count(fixed - 1) + count(fixed - 2);'
    code = procedure(lang, 'count', body)
    return (code.replace('void count', 'int count').replace('func count(width int) {', 'func count(width int) int {')
            .replace('fun count(width: Int) {', 'fun count(width: Int): Int {')
            .replace('function count(width: number) {', 'function count(width: number): number {'))


def local_count(lang):
    if lang == 'go': return 'fixed := 1'
    if lang == 'kt': return 'val fixed = 1'
    return 'const fixed = 1;' if lang in ('js', 'ts') else 'int fixed = 1;'


def observe(scripts, root):
    labels = {}
    for lang in LANGS:
        for family, variant, positive, source in cases(lang):
            path = root / f'{family}_{variant}.{lang}'
            path.write_text(source)
            labels[path] = (lang, family, variant, positive)
    run = subprocess.run([sys.executable, scripts / 'dl-analyze', '--json', *labels], cwd=root,
                         check=True, capture_output=True, text=True, timeout=60)
    report = json.loads(run.stdout)
    assert 'ast-grep' in report['checked_tools']
    by_file = {p: [] for p in labels}
    for row in report['diagnostics']:
        if row.get('growth', {}).get('reviewRequired'):
            by_file[Path(row['file'])].append(row['growth'])
    return [(lang, family, variant, positive, by_file[path])
            for path, (lang, family, variant, positive) in labels.items()]
