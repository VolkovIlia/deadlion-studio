import {join} from 'node:path';
import {digest,read} from './evidence.mjs';
import {execute} from './process.mjs';
import {campaignWorkspace} from './refactor-state.mjs';
import {contractsGate} from './prerequisite-contracts.mjs';
import {explicitPytestFiles} from './plan-check-proposal.mjs';

const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const oneMilestone = check => check.milestones?.length === 1;

async function originalFile(root,files,path) {
  const row = files[path];
  if (!row) return '';
  const oid = /^100(?:644|755) ([0-9a-f]{40}(?:[0-9a-f]{24})?) 0$/.exec(row[0]?.[0])?.[1];
  if (!oid) throw new Error('Cannot authenticate original codegen input: '+path);
  const {code,stdout} = await execute(['git','--no-replace-objects','cat-file','blob',oid],{cwd:root,timeout:2000,maxBytes:1<<20});
  if (code || digest(stdout) !== row[1]?.[1]) throw new Error('Original codegen input differs from approved bytes: '+path);
  return stdout;
}

// Inspect the original script and dependency declaration, never candidate
// requests for tools. Coincidentally named contracts harnesses stay isolated.
async function declaresTools(revision) {
  const {directory} = await campaignWorkspace(revision.root);
  const global = await read(join(directory,'global.json'));
  if (digest(JSON.stringify(global.baseline)) !== revision.baseline) throw new Error('Original campaign baseline changed');
  const readOriginal = path => originalFile(revision.root,global.baseline.files,path);
  const script = await readOriginal('scripts/codegen.sh');
  if (!/^[ \t]*datamodel-codegen[ \t]/m.test(script) || !/^[ \t]*ruff[ \t]+format[ \t]/m.test(script)) return false;
  const requirements = await readOriginal('requirements-dev.txt');
  const version = name => new RegExp('^'+name+'==([\\w.-]+)\\s*$','m').exec(requirements)?.[1];
  const generator = version('datamodel-code-generator'), ruff = version('ruff');
  if (generator !== '0.56.0' || ruff !== '0.16.2') throw new Error('No reviewed capsule CLI profile for original codegen requirements');
  return true;
}

function originalGroup(revision,parent) {
  const group = revision.catalog.filter(c=>c.milestones?.includes(parent));
  if (group.length !== 2 || !group.every(c=>oneMilestone(c) && (c.cwd ?? '.') === '.')) return;
  const gate = group.find(contractsGate), test = group.find(c=>c.type === 'functional');
  if (gate?.scope.includes('scripts/codegen.sh') && test && same(test.scope,gate.scope) &&
      same(test.argv.slice(1,3),['-m','pytest'])) return {gate,test};
}

// Both checks must already have passed catalog selection. Recover the single
// original pair, never grant CLIs by test filename, milestone ID or argv alone.
export function codegenPairs(checks, revision) {
  const pairs = [];
  for (const artifact of checks.filter(c => c.campaignCatalog && contractsGate(c) && oneMilestone(c))) {
    const parent = artifact.projectedScript ?? artifact.milestones[0];
    const group = originalGroup(revision,parent);
    if (!group) continue;
    const {gate,test} = group;
    const pin = revision.pins[revision.catalog.indexOf(test)]?.executable;
    if (!pin || [pin.real,pin.path].some(p=>!p || p === revision.root || p.startsWith(revision.root+'/')) ||
        (artifact.projectedScript ? !same(artifact.contractRuntime?.python,pin) : artifact.name !== gate.name)) continue;
    const suite = checks.filter(c => c.campaignCatalog && c.type === 'functional' && same(c.scope,artifact.scope) &&
      same(c.milestones,artifact.milestones) && (c.cwd ?? '.') === '.' && same(c.argv,test.argv));
    if (suite.length === 1 && (artifact.projectedScript || suite[0].name === test.name)) pairs.push([suite[0],pin,artifact]);
  }
  return pairs;
}

export async function qualifyCodegenGroups(checks,revision) {
  const pairs = codegenPairs(checks,revision);
  if (!pairs.length) return [];
  try {
    if (await declaresTools(revision)) for (const [suite,pin] of pairs) suite.codegenPython = pin;
    return [];
  } catch (error) {
    const denied = new Set(pairs.flatMap(([suite,,artifact])=>[suite,artifact]));
    for (const entry of denied) checks.splice(checks.indexOf(entry),1);
    return [...denied].map(entry=>({entry,reason:`${entry.name}: ${error.message}`}));
  }
}


// Runtime-only derivation: do not mutate the approved catalog or existing
// serialized task policy. A narrower selector may reuse the exact approved
// interpreter and tools of a reviewed original contracts suite.
export function relatedCodegenPin(step,revision) {
  if(!step.campaignCatalog || step.type!=='functional' || (step.cwd??'.')!=='.' ||
     !same(step.argv.slice(1,3),['-m','pytest']))return;
  const index=revision.catalog.findIndex(c=>c.name===step.name && same(c.argv,step.argv) &&
    same(c.milestones,step.milestones) && same(c.scope,step.scope));
  if(index<0)return;
  const targets=explicitPytestFiles(step.argv.slice(3));
  const pin=revision.pins[index]?.executable;
  if(!targets || !pin || [pin.real,pin.path].some(p=>!p || p===revision.root || p.startsWith(revision.root+'/')))return;
  for(const parent of new Set(revision.catalog.flatMap(c=>c.milestones??[]))){
    const group=originalGroup(revision,parent);
    if(!group || !same(revision.pins[revision.catalog.indexOf(group.test)]?.executable,pin))continue;
    const approved=explicitPytestFiles(group.test.argv.slice(3));
    if(approved && [...targets].every(p=>approved.has(p) && group.gate.scope.includes(p)))return pin;
  }
}

export async function relatedCodegenRuntime(step,revision) {
  const pin=relatedCodegenPin(step,revision);
  if(pin && await declaresTools(revision))return pin;
}
