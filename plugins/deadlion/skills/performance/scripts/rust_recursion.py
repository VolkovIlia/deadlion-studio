"""Join ast-grep's parsed Rust argument and formal lists by position, not spelling alone."""
import re

STEP = re.compile(r'([A-Za-z_]\w*)\s*[+-]\s*[1-9][0-9]*', re.ASCII)
RECEIVER = re.compile(r'(?:&\s*(?:\'\w+\s*)?)?(?:mut\s+)?self')
SCOPE = ('Direct free/self calls: sums, same-block straight-line statements and one call in '
         'a parameter-bounded range. Other control flow, dispatch and transitions are not resolved.')


def arguments(items):
    return [node['text'] for node in items if node['text'] != ',']


def dimension(captures):
    """Accept one positive constant offset on the *same formal slot* at both sites."""
    single, multi = captures['single'], captures['multi']
    symbol = single['F']['text']
    target = ''.join(single['TARGET']['text'].split())
    formals = arguments(multi['PARAMS'])
    method = bool(formals and RECEIVER.fullmatch(formals[0]))
    if target != ('self.' if method else '') + symbol:
        return None
    if method:
        formals = formals[1:]
    params = [p.partition(':')[0].strip().removeprefix('mut ') for p in formals]
    bound = single.get('BOUND')
    if symbol in params or (bound and bound['text'] not in params):
        return None
    left = arguments(multi['L'])
    right = arguments(multi['R']) if 'R' in multi else left
    if not len(left) == len(params) == len(right):
        return None
    index = single.get('I', {}).get('text')
    for param, a, b in zip(params, left, right):
        first = STEP.fullmatch(a)
        if first and first[1] == param and param != index:
            second = STEP.fullmatch(b)
            if second and second[1] == param:
                return param
    return None
