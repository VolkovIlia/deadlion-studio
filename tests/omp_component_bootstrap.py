"""Real OMP: first-stage binding with no setup or an existing four-component setup."""
from pathlib import Path

from omp_autonomy_fixture import commit, load, run
from omp_delegated_campaign import VERIFY, write
from omp_stability_smoke import approve


def seed(source, approved):
    reader = 'projects/reader'
    writer = 'projects/writer'
    target = reader + '/reader.py'
    module = reader + '/tests/test_reader.py'
    other = writer + '/tests/test_writer.py'
    components = [reader, writer, 'projects/monitor', 'projects/report']
    for path in components:
        name = Path(path).name
        (source / path / 'tests').mkdir(parents=True)
        test = path + f'/tests/test_{name}.py'
        (source / path / 'name.txt').write_text(name)
        (source / test).write_text(f'from pathlib import Path\ndef test_{name}():\n'
            f'    assert Path(__file__).parents[1].joinpath("name.txt").read_text() == "{name}"\n')
        cmd = f'cd ../.. && python3 -B -m pytest -p no:cacheprovider -q {test}' if approved else 'touch UNAUTHORIZED'
        (source / path / 'Makefile').write_text('test:\n\t@' + cmd + '\n')
    (source / 'package.json').write_text('{"scripts":{"test":"touch UNAUTHORIZED_ROOT"}}')
    original = 'def recover_lost(): return "concurrent_modification", []\n'
    (source / target).write_text(original)
    (source / module).write_text('from projects.reader.reader import recover_lost\n'
        'def test_rollover_reconnect(): assert recover_lost() == ("concurrent_modification", [])\n')
    selector = 'make -C '+reader+' test' if approved else 'python3 -m pytest -q '+module
    root_stage = ''
    if approved:
        (source / 'tests').mkdir()
        (source / 'cli.py').write_text('def version(): return 42\n')
        (source / 'tests/test_cli.py').write_text('from cli import version\ndef test_version(): assert version() == 42\n')
        root_stage = ('\n### T5: Preserve CLI version\nFiles: cli.py\nChange: Preserve public version\nTest: Version is 42\n'
                      'Verify: pytest -q tests/test_cli.py\nDepends: T4\n- [ ] done\n')
    (source / 'plan.md').write_text('# Reader\nStatus: active\n\n### T4: Preserve reconnect handling\n'
        f'Files: {target}\nChange: Preserve lost update behavior\nTest: No spurious history\n'
        f'Verify: {selector}\nDepends: —\n- [ ] done\n'+root_stage)
    commit(source, 'original component fixtures')
    return components, target, module, other, original


def component_bootstrap(source, env, plugin, server, approved=False):
    components, target, module, other, original = seed(source, approved)
    if approved:
        approve(source, env, components)  # Existing authorization, from before the user's campaign request.
    node = module + '::test_rollover_reconnect'
    def bind(selector):
        return ('deadlion_verify', dict(action='bind_invariant', milestone='T4', path=target,
            obligation='loss_resync', node=selector, reason='Reconnect must not write false history.'))
    steps = [('deadlion_verify', {'action':'campaign','plan':'plan.md'}), bind(other + '::test_writer'),
        bind(node), write(target, original.replace('return ', 'history = []; return ').replace(', []', ', history')), VERIFY]
    if approved:
        steps += [write('cli.py','def version(): return 6*7\n'), VERIFY]
    steps.append(VERIFY)
    verdict = run(plugin, source, env, server, dict(enumerate(steps)), 'Implement and verify the full plan autonomously.', 100)
    assert verdict['state'] == 'VERIFIED', (verdict, [text[-1200:] for text in server.context[-3:]])
    statefile, = Path(env['XDG_STATE_HOME'], 'deadlion/refactoring').glob('*/plan-state.json')
    state = load(statefile)
    assert state['status'] == 'COMPLETED', state
    assert [b['invariants'] for b in state['checkCatalog']['bindings']] == [[node]]
    receipt = load(state['results']['T4']['receipt'])
    assert any(c.get('coverage', {}).get('execution', {}).get('passedNames') == [node] for c in receipt['checks'])
    if approved:
        assert any(c.get('coverage',{}).get('argv') == ['make','test'] and c['status']=='PASS' for c in receipt['checks'])
        cli = load(state['results']['T5']['receipt'])
        scoped = next(c for c in cli['checks'] if c.get('coverage',{}).get('argv') == ['python3','-m','pytest','-q','tests/test_cli.py'])
        assert scoped['status']=='PASS' and scoped['coverage']['paths']==['cli.py'] and scoped['coverage']['execution']['passed']==1
    assert load(verdict['report']['receipt'])['receiptScope']['kind'] == 'CHANGED_SCOPE'
    assert not list(source.rglob('UNAUTHORIZED*'))
    print('First-stage component binding; pre-approved setup:', approved, state['id'], flush=True)


def component_approved(source, env, plugin, server):
    component_bootstrap(source, env, plugin, server, approved=True)
