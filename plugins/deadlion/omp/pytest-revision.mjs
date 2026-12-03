import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { supportedPytestArgs } from './plan-check-proposal.mjs';

const parser = fileURLToPath(new URL('pytest_revision_inventory.py',import.meta.url));

function approvedArgs(step) {
  const argv = step?.argv;
  if (!Array.isArray(argv) || !argv.every(arg=>typeof arg === 'string') ||
      !/^python(?:3(?:\.\d+)?)?$/.test(basename(argv[0] ?? '')) ||
      argv[1] !== '-m' || argv[2] !== 'pytest' || !supportedPytestArgs(argv.slice(3)) ||
      step.cwd && step.cwd !== '.') throw new Error('Unsupported pytest command or working directory');
  return argv.slice(3);
}

async function inventory(tests,before,after) {
  if (!Array.isArray(tests) || !tests.length || new Set(tests).size !== tests.length)
    throw new Error('Expected distinct modified pytest files');
  let remaining=8<<20;
  const rows = tests.map(path=>{
    if (!path.endsWith('.py') || basename(path) === 'conftest.py')
      throw new Error(`Not a supported pytest test module: ${path}`);
    const old = before.get(path), revised = after.get(path);
    if (!Buffer.isBuffer(old) || !Buffer.isBuffer(revised))
      throw new Error(`Missing original/revised pytest bytes: ${path}`);
    remaining-=old.length+revised.length;
    if(remaining<0)throw new Error('Modified test inputs exceed the 8 MiB AST inventory limit');
    return [path,old.toString('base64'),revised.toString('base64')];
  });
  const output = await parseRows(rows);
  return new Map(Object.entries(JSON.parse(output)));
}

// Never launch the project's interpreter or import project modules to compare ASTs.
function parseRows(rows) {
  const options = {env:{PATH:'/usr/bin:/bin'},timeout:5000,maxBuffer:1024 * 1024};
  return new Promise((resolve,reject)=>{
    const child = execFile('python3',['-I','-S',parser],options,(error,stdout,stderr)=>{
      if (error) reject(new Error(stderr.trim() || error.message));
      else resolve(stdout);
    });
    child.stdin.on('error',reject);
    child.stdin.end(JSON.stringify(rows));
  });
}

function reportItems(result,variant,added) {
  const report = result?.pytestReport;
  if (!report || report.version !== 1 || report.exit !== result.code || !report.items ||
      typeof report.items !== 'object' || Array.isArray(report.items) || !Array.isArray(report.deselected))
    throw new Error(`${variant}: no complete structured pytest report`);
  if (report.rejected) throw new Error(`${variant}: ${report.rejected}`);
  if (report.deselected.some(name=>added.has(name)))
    throw new Error(`${variant}: approved selection excludes added test cases`);
  const items = new Map(Object.entries(report.items));
  if (!items.size) throw new Error(`${variant}: no selected pytest nodes`);
  return items;
}

function passedRun(items,code,variant) {
  for (const [id,{phases:p}] of items) {
    if (p?.setup !== 'passed' || p.call !== 'passed' || p.teardown !== 'passed')
      throw Object.assign(new Error(`${variant}: ${id} did not pass setup, call and teardown`),
        {status:Object.values(p ?? {}).includes('failed') ? 'FAIL' : 'NOT VERIFIED'});
  }
  if (code !== 0) throw new Error(`${variant}: pytest exited ${code}`);
}

function assertionFailures(items,code,added,stopEarly) {
  const nodes = [];
  let executed = 0;
  for (const [id,{definition,phases:p,assertSpan}] of items) {
    if (stopEarly && p && !Object.keys(p).length) continue;
    if (p?.setup !== 'passed' || p.teardown !== 'passed' || (p.call !== 'failed' && p.call !== 'passed'))
      throw new Error(`baseline: ${id} did not execute a complete, unskipped test call`);
    executed++;
    if (p.call === 'passed') continue;
    if (!Array.isArray(assertSpan) || assertSpan.length !== 4 ||
        !added.get(definition)?.some(span=>span.every((pos,i)=>pos === assertSpan[i])))
      throw new Error(`baseline: ${id} failed without an assertion in an added test`);
    nodes.push(id);
  }
  if (code !== 1 || !nodes.length) throw new Error('baseline: no observed failing assertion in an added test');
  return {executed,nodes};
}

function addedCases(original,revised,added) {
  const definitions = new Set(), nodes = [];
  for (const [id,{definition}] of revised) {
    if (added.has(definition)) {
      definitions.add(definition);
      nodes.push(id);
    } else if (original.get(id)?.definition !== definition) {
      throw new Error(`Unexpected collected test: ${id}`);
    }
  }
  for (const [id,{definition}] of original) {
    if (added.has(definition) || revised.get(id)?.definition !== definition)
      throw new Error(`Original test not preserved: ${id}`);
  }
  if (definitions.size !== added.size) throw new Error('Not every added test definition was selected');
  return nodes;
}

export async function provePytestRevision({step,tests,before,after,run}) {
  const evidence = {};
  let last, phase;
  const trial=async(name,args)=>{
    phase=name;
    last=undefined;
    last=await run(name,args);
    return last;
  };
  try {
    const args = approvedArgs(step), added = await inventory(tests,before,after);
    evidence.added = [...added.keys()];
    const original = await trial('original-tests',args);
    const old = reportItems(original,'original-tests',added);
    passedRun(old,original.code,'original-tests');
    evidence.original = {passed:old.size,nodes:[...old.keys()]};
    const baseline = await trial('baseline',args);
    const red = reportItems(baseline,'baseline',added);
    const nodes = addedCases(old,red,added);
    evidence.red = assertionFailures(red,baseline.code,added,args.includes('-x'));
    const candidate = await trial('candidate',args);
    const green = reportItems(candidate,'candidate',added);
    passedRun(green,candidate.code,'candidate');
    if (green.size !== red.size || [...red].some(([id,row])=>green.get(id)?.definition !== row.definition))
      throw new Error('Baseline and candidate selected different test nodes');
    const {code,stdout,stderr} = candidate;
    evidence.green = {executed:green.size,nodes};
    return {status:'PASS',data:{code,stdout,stderr},...evidence};
  } catch (error) {
    const data=last && {code:last.code,stdout:last.stdout,stderr:last.stderr};
    return {status:error.status === 'FAIL' ? 'FAIL' : 'NOT VERIFIED',reason:error.message,phase,data,...evidence};
  }
}
