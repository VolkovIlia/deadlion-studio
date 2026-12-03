import {basename,join} from 'node:path';
import {contains,scopeList} from './coverage.mjs';

const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const python=program=>/^python(?:\d+(?:\.\d+)*)?$/.test(basename(program));
function verbosePytest(argv){
  return Array.isArray(argv) && typeof argv[0]==='string' && (python(argv[0]) ? same(argv.slice(1),['-m','pytest','-v']) :
    basename(argv[0])==='pytest' && same(argv.slice(1),['-v']));
}

export function pytestNodeFile(node){
  if(typeof node!=='string')return;
  const [file,...names]=node.split('::');
  if(scopeList([file]) && file.endsWith('.py') && /^(?:\w+::)*test_\w+(?:\[[^\n\r\x00]*\])?$/.test(names.join('::')))return file;
}

export function invariantFile(entry){
  const node=entry.argv.at(-1), file=pytestNodeFile(node);
  if(!file || !verbosePytest(entry.argv.slice(0,-1)) || !same(entry.invariants,[node]))
    throw new Error('A named invariant requires a single exact verbose pytest node selector');
  return join(entry.cwd??'.',file);
}

export async function freezeSuites(current,suites,baseline,executable){
  if(!Array.isArray(suites))throw new Error('Invalid delegated invariant suites');
  const frozen=[];
  for(const suite of suites){
    validateTemplate(suite,current);
    const files=Object.create(null);
    for(const path of suite.testFiles){
      if(!/(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/.test(path) || !Number.isInteger(baseline.files[path]?.[1]?.[0]) ||
          !contains(suite.cwd??'.',path))throw new Error('Expected an original baseline pytest module: '+path);
      files[path]=baseline.files[path][1];
    }
    const scopes=Object.fromEntries(suite.milestones.map(id=>[id,current.steps[id].scope]));
    frozen.push({cwd:suite.cwd??'.',argvPrefix:suite.argvPrefix,executable:await executable(suite),scopes,files});
  }
  return frozen;
}

function validateTemplate(suite,current){
  if(!suite || Object.keys(suite).some(k=>!['milestones','cwd','argvPrefix','testFiles'].includes(k)) ||
      !verbosePytest(suite.argvPrefix) || !scopeList([suite.cwd??'.']) || !scopeList(suite.testFiles) ||
      !Array.isArray(suite.milestones) || !suite.milestones.length || suite.milestones.some(id=>!Object.hasOwn(current.steps,id)))
    throw new Error('Invalid delegated invariant suite scope or runner');
}

export function invariantPin(revision,entry){
  const id=entry.milestones?.[0];
  if(entry.type!=='invariant' || !id || entry.milestones.length!==1 || !entry.obligations || !scopeList(entry.scope))
    throw new Error('Expected an obligation within one delegated milestone');
  const path=invariantFile(entry);
  const template=revision.invariantSuites.find(s=>Object.hasOwn(s.scopes,id) && s.cwd===(entry.cwd??'.') &&
    same(s.argvPrefix,entry.argv.slice(0,-1)) && Object.hasOwn(s.files,path) &&
    entry.scope.every(p=>s.scopes[id].some(scope=>contains(scope,p))));
  if(!template)throw new Error('Named check exceeds the delegated invariant scope or argv');
  return {executable:template.executable,files:{[path]:template.files[path]}};
}
