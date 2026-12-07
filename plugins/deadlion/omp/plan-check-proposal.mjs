import { basename } from 'node:path';
import { contains, scopeList } from './coverage.mjs';
import { pytestNodeFile } from './catalog-invariants.mjs';

const python = cmd => cmd === 'python' || cmd === 'python3';
const pytestFlags = new Set(['-q', '-v', '-vv', '-x', '-n0', '--noconftest']);

// A plan describes commands; it is never a shell program. Single/double quotes
// group literal words. A supported && joins required commands, all or none.
function commands(text) {
  if (!text || text.length > 4096 || /[\x00-\x1f\x7f`$;|<>\\#*?]/u.test(text)) return;
  const lexer = /\s+|&&|"([^"\n]*)"|'([^'\n]*)'|[^\s&'"`$;|<>\\#*?]+/gy;
  const result = [[]];
  let pos = 0, word = false;
  while (pos < text.length) {
    const m = lexer.exec(text);
    if (!m) return;
    pos = lexer.lastIndex;
    if (/^\s/.test(m[0])) { word = false; continue; }
    if (m[0] === '&&') { if (!result.at(-1).length) return; result.push([]); word = false; continue; }
    // Refuse concatenated quotes and unrepresentable empty arguments.
    const value = m[1] ?? m[2] ?? m[0];
    if (word || !value) return;
    result.at(-1).push(value);
    word = true;
  }
  return result.at(-1).length ? result : undefined;
}

const localPath = p => typeof p === 'string' && /^[A-Za-z0-9_][\w./-]*$/.test(p) && scopeList([p]);
const testFile = p => localPath(p) && /(?:^|\/)(?:tests?\/.*|test_[^/]*|[^/]*[._-](?:spec|test))\.(?:py|[cm]?[jt]sx?)$/.test(p);
const pytestTarget = arg => {
  const [file, ...ids] = arg.split('::');
  return testFile(file) && file.endsWith('.py') && (ids.every(id => /^\w+$/.test(id)) || pytestNodeFile(arg) === file);
};

export function explicitPytestFiles(args) {
  const targets = new Set();
  for (let i = 0; i < args.length; i++) {
    if (pytestFlags.has(args[i])) continue;
    if (args[i] === '-o' && args[i+1] === 'addopts=') { i++; continue; }
    if (args[i] === '-k' && /^[\w ().-]+$/.test(args[i+1] ?? '')) { i++; continue; }
    if (!pytestTarget(args[i])) return;
    targets.add(args[i].split('::',1)[0]);
  }
  if (targets.size) return targets;
}

export function supportedPytestArgs(args) {
  return !!explicitPytestFiles(args);
}

function checkType(argv) {
  const [cmd, ...args] = argv;
  if (python(cmd)) {
    if (args[0] === '-m' && args[1] === 'pytest' && supportedPytestArgs(args.slice(2))) return 'functional';
  }
  if (cmd === 'pytest' && supportedPytestArgs(args)) return 'functional';
  if (cmd === 'node' && args[0] === '--test' && args.length > 1 && args.slice(1).every(testFile)) return 'functional';
  if (cmd === 'npm') {
    const offset = args[0] === '--prefix' && localPath(args[1]) ? 2 : 0;
    if (args[offset] === 'test' && (args.length === offset+1 || args[offset+1] === '--' &&
        args.length > offset+2 && args.slice(offset+2).every(testFile))) return 'functional';
  }
  if (cmd === 'make' && (args.join(' ') === 'test' || args.length === 3 && args[0] === '-C' && localPath(args[1]) && args[2] === 'test')) return 'functional';
  if (['python','python3','bash','sh'].includes(cmd) && localPath(args[0]) &&
      args[0].endsWith(cmd.startsWith('python') ? '.py' : '.sh') && args.slice(1).every(x => /^[\w-]+$/.test(x))) return 'artifact';
}

function pythonCommand(policy) {
  const runners = new Set([policy.tests, ...(policy.checks ?? []).map(c => c.argv)].filter(a => a &&
    python(basename(a[0])) && a[1] === '-m' && a[2] === 'pytest').map(a => a[0]));
  return runners.size === 1 ? [...runners][0] : undefined;
}

function alreadyCovered(check, policy, step, needsCount=true) {
  const existing = [...policy.checks ?? []];
  if (policy.tests) existing.push({type:'functional',argv:policy.tests,scope:policy.testsScope});
  return existing.some(c => c.type === check.type && (!c.eligibleFrom || c.eligibleFrom === step.id) &&
    (c.type === 'artifact' ? c.requirement === check.requirement : !needsCount || c.requireTestCount || basename(c.argv[0]) === 'pytest' ||
      c.argv[1] === '-m' && c.argv[2] === 'pytest') &&
    (c.cwd ?? '.') === '.' && JSON.stringify(c.argv) === JSON.stringify(check.argv) &&
    check.scope.every(p => c.scope?.some(s => check.type === 'artifact' ? s === p : contains(s,p))));
}

export function planCheckProposal(steps, policy) {
  const catalog = [], unsupported = [], runner = pythonCommand(policy);
  for (const step of Object.values(steps)) {
    const pipeline = commands(step.verify);
    const types = pipeline?.map(checkType);
    if (!types?.length || types.some(t => !t) || step.scope.includes('.')) {
      unsupported.push(`${step.id}: unsupported command or unbounded scope: ${step.verify}`);
      continue;
    }
    pipeline.forEach((argv, i) => {
      if (runner && python(argv[0])) argv[0] = runner;
      const type = types[i];
      const check = { name:`${step.id} Verify ${i+1}`, type, argv, cwd:'.', scope:step.scope, milestones:[step.id],
        ...(type === 'artifact' && {requirement:step.test}) };
      if (!alreadyCovered(check, policy, step)) catalog.push(check);
    });
  }
  return {catalog, unsupported};
}

export const offlinePytest = argv => /^python(?:3(?:\.\d+)?)?$/.test(basename(argv[0])) &&
  argv[1] === '-m' && argv[2] === 'pytest';

// A scoped check does not inherit the repository pytest.ini addopts: a duplicate
// -q suppresses the summary the parser must read, and -n auto is not part of the
// requested scope. The check identity stays the pinned argv; only the actual
// command and its receipt carry the explicit reset.
export function scopedPytestArgv(argv) {
  if (!offlinePytest(argv)) return argv;
  if (argv.includes('-o') && argv[argv.indexOf('-o') + 1] === 'addopts=') return argv;
  return [...argv.slice(0, 3), '-o', 'addopts=', ...argv.slice(3)];
}

export function scopedPytestArgs(args) {
  if (args.includes('-o') && args[args.indexOf('-o') + 1] === 'addopts=') return args;
  return ['-o', 'addopts=', ...args];
}

// External standing consent is checkout/plan specific. Pytest goes through
// the offline capsule; new host commands require their exact argv in the grant.
export function standingPlanChecks(task, spec) {
  const grant = task.policy.autonomousPlanChecks;
  if (!task.policyFile || !task.policyHash || !grant || grant.root !== task.root || grant.plan !== spec.path) return;
  const proposal = planCheckProposal(spec.steps, task.policy);
  for (const entry of proposal.catalog) {
    if (entry.argv[0] === 'pytest') entry.argv = [pythonCommand(task.policy) ?? 'python3','-m','pytest',...entry.argv.slice(1)];
    if (!offlinePytest(entry.argv) && !alreadyCovered(entry,task.policy,spec.steps[entry.milestones[0]],false) &&
        !(grant.scripts ?? []).some(argv => JSON.stringify(argv) === JSON.stringify(entry.argv)))
      proposal.unsupported.push(`${entry.name}: host command is outside the pinned executable grant`);
  }
  return proposal;
}
