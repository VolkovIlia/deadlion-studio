import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { access, chmod, link, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { invariantRisk } from '../plugins/deadlion/omp/gate.mjs';

async function checkout(t, files) {
  const root = await mkdtemp(join(tmpdir(), 'dl-python-risk-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root,path)),{recursive:true});
    await writeFile(join(root,path),text);
  }
  return root;
}

const loss = (path, evidence = 'heuristic') => ({path, classes: ['loss handling'], obligations: ['loss_resync'], evidence});
const comment = '# Handle RRULE removal: previously-recurring event lost its RRULE';

async function check(t, files, expected) {
  const root = await checkout(t, files);
  for (const declarationsOnly of [true, false]) {
    const risk = await invariantRisk({root}, Object.keys(files), {}, {declarationsOnly});
    assert.deepEqual(risk, expected);
  }
}

test('RRULE loss in a comment does not impose an invariant on calendar queue work', async t => {
  await check(t, {'celery_app.py': `def publish(queue, event):\n    ${comment}\n    queue.put(event)\n`}, []);
});

test('pool capacity keys and log fields are not overflow events in a different worker', async t => {
  const pool = 'options = {"max_overflow": 4}\nengine(max_overflow=4)\nlog("pool max_overflow=%d", 4)\n';
  const files = {'database.py':pool, 'worker.py':'queue = make_queue()\n'};
  await check(t, files, []);
  files['database.py'] += 'if reason == "max_overflow": notify()\n';
  await check(t, files, [loss('database.py', 'cross-file')]);
  files['database.py'] = pool + 'def on_queue_overflow(): notify()\n';
  await check(t, files, [loss('database.py')]);
});

test('executable loss and recovery still require evidence, including text after a literal hash', async t => {
  await check(t, {
    'worker.py': 'def handle(lost, event):\n    if lost:\n        recover(event)  # batch boundary\n',
    'journal.py': 'def note(queue):\n    queue.log("""topic #\n# lost event""")  # note only\n',
    'unicode.py': 'label = "𐐀"; queue = lost# comment after a non-BMP character\r\n',
  }, [loss('worker.py'), loss('journal.py'), loss('unicode.py')]);
});

test('cross-file evidence must come from outside Python comments', async t => {
  const source = {'event.py': 'lost = True\n', 'bus.py': 'pass  # recover()\n'};
  await check(t, source, []);
  source['bus.py'] = 'def recover(): pass  # reset\n';
  await check(t, source, [loss('event.py', 'cross-file')]);
});

test('T45: losing score weight and restoring settings in docstrings are not loss handling', async t => {
  const score = 'def score():\n    """When a signal is lost, its score weight is lost too."""\n    return 1\n';
  const settings = 'async def reset(): "restore the default settings"\n';
  await check(t, {'score.py': score, 'settings.py': settings}, []);
  await check(t, {'score.py': score, 'settings.py': 'def restore(): pass\n'}, []);
  await check(t, {'score.py': 'lost = True\n', 'settings.py': settings}, []);
  await check(t, {'score.py': 'lost = True\n', 'settings.py': 'def restore(): pass\n'},
    [loss('score.py', 'cross-file')]);
});

test('ignore only docstrings in their declaring scope, including CRLF and Unicode columns', async t => {
  const nested = [
    '("lost"  # module documentation', ' " events")',
    'class 𐐀𐐀𐐀𐐀: "lost"; restore()',
    'def outer():', '    ("lost" " weight")',
    '    class Inner:', '        """lost', '        weight"""',
    '        async def measure(self): r"lost"; restore()',
  ].join('\r\n');
  await check(t, {'nested.py': nested}, []);
  await check(t, {
    'handler.py': 'def on_lost(): """help\ntext""";restore()  # retained handler\n',
    'suffix.py': 'class 𐐀𐐀𐐀𐐀: "guide";lost=restore()\r\n',
  }, [loss('handler.py'), loss('suffix.py')]);
});

test('non-docstring expressions and runtime literals remain loss evidence', async t => {
  const files = {
    'call.py': 'restore("""lost\nweight""")\n',
    'later.py': 'def restore(): pass; "lost"\n',
    'conditional.py': 'if restore():\n    "lost"\n',
    'formatted.py': 'def restore(): f"lost {event}"\n',
    'bytes.py': 'def restore(): b"lost"\n',
  };
  await check(t, files, Object.keys(files).map(path => loss(path)));
});

test('malformed Python retains its raw risk without contaminating valid files', async t => {
  await check(t, {
    'broken.py': 'def worker(queue)\n    pass  # lost event\n',
    'broken_doc.py': '"lost"\nif restore(:\n',
    'broken_scope.py': '"lost"\nreturn restore()\n',
    'calendar.py': `queue = []  ${comment}\n`,
  }, [loss('broken.py'), loss('broken_doc.py'), loss('broken_scope.py')]);
});

test('mixed-language scan preserves Rust evidence', async t => {
  await check(t, {
    'calendar.py': `queue = []  ${comment}\n`,
    'worker.rs': '#[cfg(feature = "lost")]\nfn run() { recover(); }\n',
  }, [loss('worker.rs')]);
});

test('tokenization does not run source, project Python, or project imports', async t => {
  const marker = "open('executed', 'w').close()\n";
  const root = await checkout(t, {'source.py': '"lost"\n' + marker + 'queue = []\n',
    'tokenize.py': marker, 'sitecustomize.py': marker, 'python3': '#!/bin/sh\ntouch executed\nexit 1\n'});
  await chmod(join(root, 'python3'), 0o755);
  const gate = new URL('../plugins/deadlion/omp/gate.mjs', import.meta.url);
  // Set the checkout environment after loading the gate, isolating the scan from host startup.
  const script = `import {invariantRisk} from ${JSON.stringify(gate.href)};
    process.chdir(process.argv[1]);
    process.env.PATH = process.cwd() + ':/usr/bin:/bin';
    process.env.PYTHONPATH = process.cwd();
    console.log(JSON.stringify(await invariantRisk({root:process.cwd()}, ['source.py'])));`;
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script, root], {timeout:5000});
  assert.deepEqual(JSON.parse(output), []);
  await assert.rejects(access(join(root, 'executed')), {code: 'ENOENT'});
});

test('risk-free Python needs no subprocess; scanning a risky scope needs at most one', async t => {
  const files = Object.fromEntries(Array.from({length: 12}, (_, i) => [`scope${i}.py`,
    i % 2 ? `queue = []  ${comment}\n` : '"lost"\nqueue = []\n']));
  const root = await checkout(t, {...files, 'safe.py': '"documentation"\nname = 1  # safe\n'});
  const spawns = channel('child_process');
  let count = 0;
  const countSpawn = () => { count++; };
  spawns.subscribe(countSpawn);
  t.after(() => spawns.unsubscribe(countSpawn));
  assert.deepEqual(await invariantRisk({root}, ['safe.py'], {}), []);
  assert.equal(count, 0);
  assert.deepEqual(await invariantRisk({root}, Object.keys(files), {}), []);
  assert.ok(count <= 1, `launched ${count} subprocesses`);
  t.diagnostic(`safe scope: 0 launches; 12 candidate files: ${count} launch(es)`);
});

test('interrupted or exhausted scans cannot return a clean verdict', async t => {
  const root = await checkout(t, {'worker.py': '"lost"\nqueue = []\n'});
  for (const options of [{signal: AbortSignal.abort()}, {timeout: 0}]) {
    await assert.rejects(invariantRisk({root}, ['worker.py'], options), /abort|cancel|budget|timeout/i);
  }
});

test('aborting the active Python inventory cannot suppress raw risk', async t => {
  const root = await checkout(t, {'worker.py': '"lost"\nqueue = []\n'});
  const controller = new AbortController();
  const spawns = channel('child_process');
  const abort = () => queueMicrotask(() => controller.abort());
  spawns.subscribe(abort);
  t.after(() => spawns.unsubscribe(abort));
  await assert.rejects(invariantRisk({root}, ['worker.py'], {signal: controller.signal}), {name: 'AbortError'});
});

test('the optional prose pass retains raw risk when its aggregate source budget is exceeded', async t => {
  const padding = 'é'.repeat(128 * 1024);
  const root = await checkout(t, {'doc.py': `"lost ${padding}"\nqueue = []\n`,
    'comment.py': `#${padding}\nqueue = []  ${comment}\n`});
  const paths = Array.from({length: 32}, (_, i) => `worker${i}.py`);
  for (const [i, path] of paths.entries()) await link(join(root, i % 2 ? 'doc.py' : 'comment.py'), join(root, path));
  assert.deepEqual(await invariantRisk({root}, paths), paths.map(path => loss(path)));
});


test('Python regex matches and pytest match arguments do not borrow a Rust enum', async t => {
  await check(t, {
    'states.rs': 'enum State { Pending, Done }',
    'format.py': 'match = expression.match(value)\nif match: consume(match)\n',
    'test_format.py': 'with pytest.raises(ValueError, match="closed"):\n    reject()\n',
  }, []);
});

test('Python state dispatch still asks for terminal-state evidence', async t => {
  await check(t, {'state.py':'def transition(state):\n    match state:\n        case "done": return state\n'}, [
    {path:'state.py',classes:['state machine'],obligations:['terminal_state_absorption'],evidence:'heuristic'},
  ]);
});


test('a test label and unrelated file I/O do not become runtime recovery obligations',async t=>{
  await check(t,{
    'tests/test_deal.py':'def test_lost_remains_terminal(): assert "lost" == "lost"\n',
    'migration.py':'dropped_tables = find_drops()\n',
    'download.py':'response.write(data)\n',
    'worker.py':'def recover(): restore(queue)\n',
  },[]);
  await check(t,{'runtime.py':'def restore_revision(db): db.load(); db.save()\n'},[
    {path:'runtime.py',classes:['persistence continuity'],obligations:['persistence_revision_continuity'],evidence:'heuristic'},
  ]);
});
