"""Exercise a live editor interpreter mismatch without changing the workspace or weakening Pyright."""
from http.server import HTTPServer
import importlib.util
import json
import os
from pathlib import Path
import shutil
import tempfile
import threading
import venv

from omp_autonomy_fixture import command, commit, installed, load, run
from omp_engineering_smoke import Transport
from omp_stability_smoke import write


def private_python(root):
    prefix = root / 'approved-python'
    venv.EnvBuilder(symlinks=True).create(prefix)
    site = next(prefix.glob('lib/python*/site-packages'))
    for name in ('pytest', '_pytest', 'py', 'pluggy', 'packaging', 'pygments', 'iniconfig', 'exceptiongroup', 'tomli'):
        spec = importlib.util.find_spec(name)
        if not spec or not spec.origin:
            continue
        path = Path(spec.origin)
        if spec.submodule_search_locations is None:
            shutil.copy(path, site / path.name)
        else:
            shutil.copytree(path.parent, site / name, ignore=shutil.ignore_patterns('__pycache__'))
    pkg = site / 'private_inventory_types'
    pkg.mkdir()
    (pkg/'py.typed').touch()
    (pkg/'__init__.py').write_text('def quantity(value: int) -> int:\n    return value\n')
    return prefix / 'bin/python'


def pinned_recovery(root, server):
    source, env, plugin = installed(root, server)
    python = private_python(root)
    (source/'tests').mkdir()
    (source/'.omp').mkdir(exist_ok=True)
    (source/'.omp/lsp.json').write_text(json.dumps({'servers':{k:{'disabled':True} for k in ('basedpyright','pylsp','ruff','ty')}}))
    (source/'pyrightconfig.json').write_text(json.dumps({'typeCheckingMode':'basic','venvPath':'.','venv':'venv'}))
    (source/'stock.py').write_text('def value() -> int: return 42\n')
    (source/'bootstrap.py').write_text('value=42\n')
    (source/'tests/test_stock.py').write_text('from stock import value\ndef test_quantity(): assert value()==42\n')
    (source/'tests/test_bootstrap.py').write_text('from bootstrap import value\ndef test_baseline(): assert value==42\n')
    with (source/'.gitignore').open('a') as ignore:
        ignore.write('\n__pycache__/\n.pytest_cache/\n')
    (source/'plan.md').write_text('Status: active\n\n### T28: Count stock\nFiles: stock.py\nChange: Delegate to typed quantity\n'
        'Test: Preserve integer stock\nVerify: python -m pytest -q tests/test_stock.py\nDepends: —\n')
    commit(source,'freeze typed inventory contract')
    policy=root/'policy.json'
    policy.write_text(json.dumps({'autonomousPlanChecks':{'root':str(source.resolve()),'plan':'plan.md'},
        'checks':[{'name':'bootstrap','type':'functional','scope':['bootstrap.py'],'argv':[str(python),'-m','pytest','-q','tests/test_bootstrap.py']}],
        'maxCorrections':1}))
    env={**env,'DL_ENGINEERING_POLICY':str(policy)}
    bad='from private_inventory_types import quantity\n\ndef value() -> int:\n    label: str = quantity(42)\n    return int(label)\n'
    good='from private_inventory_types import quantity\n\ndef value() -> int:\n    return quantity(42)\n'
    inspect=('lsp',{'action':'diagnostics','file':'stock.py'})
    steps={0:('deadlion_verify',{'action':'campaign','path':'plan.md'}),1:write('stock.py',bad),2:inspect,
           3:('deadlion_verify',{}),4:write('stock.py',good),5:inspect,6:('deadlion_verify',{}),7:('deadlion_verify',{})}
    verdict=run(plugin,source,env,server,steps,'Implement the full stock campaign autonomously.',100)
    assert verdict['state']=='VERIFIED' and verdict['scope']=='mission',(verdict,server.context[-1][-1300:])
    state_path,=Path(env['XDG_STATE_HOME'],'deadlion/refactoring').glob('*/plan-state.json')
    state=load(state_path);receipt=Path(state['results']['T28']['receipt']);stage=load(receipt)
    check=next(c for c in stage['checks'] if c['name']=='lsp stock.py')
    assert check['status'] in ('PASS','WARNING') and check['pyrightQualification']['python']==str(python),check
    attempts=(load(f) for f in receipt.parent.glob('gate-*.json'))
    assert any(c.get('pyrightQualification') and c['status']=='FAIL' and
               any(d['rule']=='reportAssignmentType' for d in c['pyrightQualification']['file']['diagnostics'])
               for attempt in attempts for c in attempt['checks'] if c['name']=='lsp stock.py')
    assert any('reportMissingImports' in ctx for ctx in server.context)
    final=load(verdict['report']['receipt']); assert final['source']==state['checkpoint'] and final['receiptScope']['kind']=='CHANGED_SCOPE'
    assert any(c['name']=='lsp stock.py' and c.get('pyrightQualification') for c in final['checks']),final['checks']
    assert command(source,env,'/deadlion refactor report').startswith('VERIFIED code verification')
    site=next(python.parents[1].glob('lib/python*/site-packages'))
    (site/'private_inventory_types/__init__.py').write_text('def quantity(value: int) -> str:\n    return str(value)\n')
    assert command(source,env,'/deadlion refactor report').startswith('NOT VERIFIED code verification')
    print('PASS: saved native failure, pinned interpreter, current-byte milestone and final receipt',flush=True)


if __name__=='__main__':
    with tempfile.TemporaryDirectory(prefix='dl-pinned-pyright-',dir=os.environ.get('TMPDIR','/var/tmp')) as d, HTTPServer(('127.0.0.1',0),Transport) as server:
        threading.Thread(target=server.serve_forever,daemon=True).start();pinned_recovery(Path(d),server)
