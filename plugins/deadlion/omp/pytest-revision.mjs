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
    // Only the frozen workspace's explicit null attests checkpoint absence.
    if (!before.has(path) || (old !== null && !Buffer.isBuffer(old)) || !Buffer.isBuffer(revised))
      throw new Error(`Missing original/revised pytest bytes: ${path}`);
    remaining-=(old?.length ?? 0)+revised.length;
    if(remaining<0)throw new Error('Modified test inputs exceed the 8 MiB AST inventory limit');
    return [path,old === null ? null : old.toString('base64'),revised.toString('base64')];
  });
  const output = await parseRows(rows);
  const found = JSON.parse(output);
  return {added: new Map(Object.entries(found.added)), replaced: new Map(Object.entries(found.replaced))};
}

function originalSelectors(args,absent) {
  if (!absent.size) return args;
  const remaining = [], removed = new Set();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '-k' || arg === '-o') {
      remaining.push(arg,args[++i]);
      continue;
    }
    const path = arg.split('::',1)[0];
    if (absent.has(path)) removed.add(path);
    else remaining.push(arg);
  }
  if (removed.size !== absent.size) throw new Error('New pytest module requires an explicit approved target');
  // Every option remains intact; the only reason this approved argv can now
  // be unsupported is that its last explicit target was removed.
  return supportedPytestArgs(remaining) ? remaining : null;
}

// Never launch the project's interpreter or import project modules to compare ASTs.
function parseRows(rows,mode) {
  const options = {env:{PATH:'/usr/bin:/bin'},timeout:5000,maxBuffer:1024 * 1024};
  return new Promise((resolve,reject)=>{
    const child = execFile('python3',['-I','-S',parser,...(mode?[mode]:[])],options,(error,stdout,stderr)=>{
      if (error) reject(new Error(stderr.trim() || error.message));
      else resolve(stdout);
    });
    child.stdin.on('error',reject);
    child.stdin.end(JSON.stringify(rows));
  });
}

const validItem=row=>row && typeof row.definition==='string' && row.definition &&
  row.phases && typeof row.phases==='object' && !Array.isArray(row.phases) &&
  Object.entries(row.phases).every(([phase,outcome])=>['setup','call','teardown'].includes(phase) &&
    ['passed','skipped','failed'].includes(outcome));

function validReport(report,code){
  return report?.version===1 && report.exit===code && report.items && typeof report.items==='object' &&
    !Array.isArray(report.items) && Array.isArray(report.deselected);
}

function reportItems(result,variant,added) {
  const report = result?.pytestReport;
  if (!validReport(report,result?.code))
    throw new Error(`${variant}: no complete structured pytest report (exit ${result?.code}); inspect runner diagnostics`);
  if (report.rejected) throw new Error(`${variant}: ${report.rejected}`);
  if (added && report.marked) throw new Error(`${variant}: skip/xfail marker: ${report.marked}`);
  if (added && report.deselected.some(name=>added.has(name)))
    throw new Error(`${variant}: approved selection excludes added test cases`);
  const items = new Map(Object.entries(report.items));
  if (!items.size) throw new Error(`${variant}: no selected pytest nodes`);
  for(const [id,row] of items)
    if(!id || !validItem(row))throw new Error(`${variant}: invalid structured pytest item`);
  return items;
}

function failedCall(items,code){
  if(code!==1)return;
  for(const {phases:p,failedCall,definition} of items.values())
    if(failedCall===true && p?.setup==='passed' && p.call==='failed' && p.teardown==='passed')
      return definition;
}

const complete=p=>p.setup==='passed' && p.call==='passed' && p.teardown==='passed';

function passedRun(items,code,variant) {
  const failed=failedCall(items,code);
  if(failed)throw Object.assign(new Error(`${variant}: test call failed: ${failed}`),
    {status:'FAIL',failureKind:'TEST_ASSERTION'});
  for (const [id,{phases:p}] of items) {
    if (!complete(p))
      throw Object.assign(new Error(`${variant}: ${id} did not pass setup, call and teardown`),
        {status:Object.values(p ?? {}).includes('failed') ? 'FAIL' : 'NOT VERIFIED'});
  }
  if (code !== 0) throw new Error(`${variant}: pytest exited ${code}`);
}

function matchesAssertion(spans,observed) {
  return Array.isArray(observed) && observed.length === 4 &&
    spans?.some(span=>span.every((position,i)=>position === observed[i]));
}

function assertionFailures(items,code,spans,stopEarly,absent,replaced) {
  const nodes = [];
  const unproven = new Set(absent);
  const observed = new Set(), failed = new Set();
  let executed = 0;
  for (const [id,{definition,phases:p,assertSpan}] of items) {
    if (stopEarly && p && !Object.keys(p).length) continue;
    if (p?.setup !== 'passed' || p.teardown !== 'passed' || (p.call !== 'failed' && p.call !== 'passed'))
      throw new Error(`baseline: ${id} did not execute a complete, unskipped test call`);
    executed++;
    observed.add(definition);
    if (p.call === 'passed') continue;
    if (!matchesAssertion(spans.get(definition),assertSpan))
      throw new Error(`baseline: ${id} failed without an assertion in an added test`);
    nodes.push(id);
    failed.add(definition);
    unproven.delete(definition.split('::',1)[0]);
  }
  if (code !== 1 || !nodes.length) throw new Error('baseline: no observed failing assertion in an added test');
  if (unproven.size) throw new Error('baseline: no failing assertion in new module: '+[...unproven].join(', '));
  // A named rewrite must change observable behavior: a weakened assertion that
  // already passed at baseline is not a revision of the oracle.
  for (const definition of replaced.keys())
    if (observed.has(definition) && !failed.has(definition))
      throw new Error('baseline: replaced test passed: '+definition);
  return {executed,nodes};
}

function addedCases(original,revised,added,replaced) {
  const definitions = new Set(), nodes = [];
  for (const [id,{definition}] of revised) {
    if (added.has(definition)) {
      definitions.add(definition);
      nodes.push(id);
    } else if (replaced.has(definition)) {
      if (original.get(id)?.definition !== definition) throw new Error(`Replaced test was not original: ${id}`);
    } else if (original.get(id)?.definition !== definition) {
      throw new Error(`Unexpected collected test: ${id}`);
    }
  }
  for (const [id,{definition}] of original) {
    if (added.has(definition) || replaced.has(definition)) continue;
    if (revised.get(id)?.definition !== definition) throw new Error(`Original test not preserved: ${id}`);
  }
  if (definitions.size !== added.size) throw new Error('Not every added test definition was selected');
  return nodes;
}

export function candidateEvidence(result,step){
  const {code,stdout,stderr}=result;
  const data={code,stdout,stderr};
  if(result.pytestReport?.workerPolicy)data.workerPolicy=result.pytestReport.workerPolicy;
  let items;
  try {
    items=reportItems(result,'candidate');
    if(result.pytestReport.deselected.length && !(step.requireTestCount==='catalog' && step.argv.includes('-k')))
      throw new Error('candidate: unexpected deselected pytest nodes');
    passedRun(items,code,'candidate');
    return {status:'PASS',data,execution:{source:'pytest phase report',passed:items.size,incomplete:false,passedNames:[...items.keys()]}};
  } catch(error){
    const passedNames=[];
    if(items)for(const [id,{phases}] of items)if(complete(phases))passedNames.push(id);
    const execution={source:'pytest phase report',passed:passedNames.length,incomplete:true,passedNames};
    return {status:error.status??'NOT VERIFIED',reason:error.message,failureKind:error.failureKind,data,execution};
  }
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
    const args = approvedArgs(step);
    const {added, replaced} = await inventory(tests,before,after);
    const revisionNodes = new Set([...added.keys(), ...replaced.keys()]);
    const spans = new Map([...added, ...replaced]);
    evidence.added = [...added.keys()];
    if (replaced.size) evidence.replaced = [...replaced.keys()];
    const absent = new Set(tests.filter(path=>before.get(path) === null));
    const retained = originalSelectors(args,absent);
    let old = new Map();
    if (retained) {
      const original = await trial('original-tests',retained);
      old = reportItems(original,'original-tests',revisionNodes);
      passedRun(old,original.code,'original-tests');
      evidence.original = {passed:old.size,nodes:[...old.keys()]};
    } else {
      evidence.original = {status:'NOT_APPLICABLE',passed:0,nodes:[]};
    }
    if (absent.size) evidence.original.absent = [...absent];
    const baseline = await trial('baseline',args);
    const red = reportItems(baseline,'baseline',revisionNodes);
    const nodes = addedCases(old,red,added,replaced);
    evidence.red = assertionFailures(red,baseline.code,spans,args.includes('-x'),absent,replaced);
    const candidate = await trial('candidate',args);
    const green = reportItems(candidate,'candidate',revisionNodes);
    passedRun(green,candidate.code,'candidate');
    if (green.size !== red.size || [...red].some(([id,row])=>green.get(id)?.definition !== row.definition))
      throw new Error('Baseline and candidate selected different test nodes');
    const {code,stdout,stderr} = candidate;
    evidence.green = {executed:green.size,nodes};
    return {status:'PASS',data:{code,stdout,stderr},...evidence};
  } catch (error) {
    const data=last && {code:last.code,stdout:last.stdout,stderr:last.stderr};
    return {status:error.status === 'FAIL' ? 'FAIL' : 'NOT VERIFIED',reason:error.message,failureKind:error.failureKind,phase,data,...evidence};
  }
}

export async function preserveFinalOracle(path,before,after,replacements=[]){
  if(!Buffer.isBuffer(before) || !Buffer.isBuffer(after) || before.length+after.length>(8<<20))
    throw new Error('Missing or oversized historical oracle bytes: '+path);
  await parseRows([[path,before.toString('base64'),after.toString('base64'),replacements]],'--preserve');
}


export async function preserveNegativeAssertions(path,before,after,nodes){
  if(!nodes.length)return;
  if(!Buffer.isBuffer(before) || !Buffer.isBuffer(after) || before.length+after.length>(8<<20))
    throw new Error('Missing or oversized negative control bytes: '+path);
  await parseRows([[path,before.toString('base64'),after.toString('base64'),nodes]],'--assertions');
}

export function finalEvidence(result,step,prior,required=[]){
  const verdict=candidateEvidence(result,step);
  if(verdict.status!=='PASS')return verdict;
  try{
    const definitions=new Set([...(prior?.added??[]),...(prior?.replaced??[])]);
    const items=reportItems(result,'final candidate',definitions);
    const nodes=new Set([...required,...(prior?.original?.nodes??[]),...(prior?.red?.nodes??[]),...(prior?.green?.nodes??[])]);
    for(const node of nodes)if(!items.has(node))throw new Error('Final comparison lost a previously verified test: '+node);
    const selected=new Set([...items.values()].map(row=>row.definition));
    for(const definition of definitions)if(!selected.has(definition))throw new Error('Final comparison lost a regression definition: '+definition);
    return verdict;
  }catch(error){
    return {...verdict,status:'NOT VERIFIED',reason:error.message,execution:{...verdict.execution,incomplete:true}};
  }
}
