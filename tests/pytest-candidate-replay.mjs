// Read-only codegen replay: CAMPAIGN_DIRECTORY CANDIDATE_UUID EXPECTED_COUNT REQUIRED_NODE [PRIVATE_CHECKOUT [SELECTED_CHECK_JSON]].
import assert from 'node:assert/strict';
import {chmod,mkdir,mkdtemp,readFile,readdir,realpath,rm,writeFile} from 'node:fs/promises';
import {dirname,join,relative,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {materialize,readBundle} from '../plugins/deadlion/omp/candidate-bundle.mjs';
import {digest} from '../plugins/deadlion/omp/evidence.mjs';
import {execute} from '../plugins/deadlion/omp/process.mjs';
import {campaignPytestCheck} from '../plugins/deadlion/omp/pytest-campaign.mjs';
import {catalogRevision} from '../plugins/deadlion/omp/campaign-check-catalog.mjs';
import {qualifyCodegenGroups} from '../plugins/deadlion/omp/pytest-codegen-group.mjs';

const [directory, candidate, count, requiredNode, privateRoot, selected] = process.argv.slice(2);
assert.ok(/^[1-9]\d*$/.test(count) && requiredNode?.includes('::'), 'Supply an independent test count and required passing node ID');
const json = async path => JSON.parse(await readFile(path));
const state = await json(join(directory, 'plan-state.json'));
const bundle = join(resolve(directory),'candidates',candidate);
const {manifest,blobs} = await readBundle(bundle);
assert.ok(state.candidates[manifest.milestone].includes(bundle),'Bundle is not registered for this milestone');
const taskDirectory = join(dirname(dirname(resolve(directory))),manifest.task);
const task = await json(join(taskDirectory,'task.json'));
const source = digest(JSON.stringify(manifest.candidate));
let receipt;
for (const name of await readdir(taskDirectory)) {
  if (!/^gate-[\da-f-]+\.json$/.test(name)) continue;
  const gate = await json(join(taskDirectory,name));
  if (gate.source === source && gate.task === manifest.task && gate.baselineHash === manifest.checkpoint) {
    assert.deepEqual(gate.paths,manifest.paths);
    receipt = name;
    break;
  }
}
assert.ok(receipt,'No saved receipt matches the entire candidate snapshot');
assert.equal(task.baselineHash, manifest.checkpoint);
assert.equal(task.root, manifest.candidate.root);
assert.equal(state.checkCatalog.challenge, task.catalogRevision);
assert.deepEqual(await qualifyCodegenGroups(task.policy.checks, catalogRevision(state)),[]);
const original = task.policy.checks.find(s => s.campaignCatalog && s.type === 'functional');
const step = selected ? await json(selected) : original;
assert.deepEqual(step.argv, original.argv);
assert.deepEqual(step.milestones, original.milestones);
assert.deepEqual(step.codegenPython, task.policy.checks.find(c => c.contractRuntime).contractRuntime.python);
assert.deepEqual(step.scope, manifest.paths);
// Reconstruct only admissible, verified capsule files. Changed files come
// from the saved bundle, not the checkout or the Git index.
async function reconstruct(cache) {
  const root = join(cache,'candidate'), spec = join(cache,'inputs.json');
  const files = {...manifest.candidate.files};
  for (const path of manifest.paths) delete files[path];
  await mkdir(root,{mode:0o700});
  await writeFile(spec,JSON.stringify([files,[]]));
  const copier = fileURLToPath(new URL('../plugins/deadlion/omp/pytest_workspace.py',import.meta.url));
  const result = await execute(['python3','-I',copier,state.root,spec,root],{timeout:30000});
  assert.equal(result.code,0,result.stderr);
  for (const entry of await readdir(root,{recursive:true,withFileTypes:true})) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath,entry.name);
    await chmod(path,files[relative(root,path)][1][0] & 0o777);
  }
  await materialize(root,manifest.entries,blobs);
  return root;
}
const cache = await mkdtemp(join(tmpdir(), 'dl-capsule-replay-'));
process.env.XDG_CACHE_HOME = cache;
try {
  const root = privateRoot ? await realpath(privateRoot) : await reconstruct(cache);
  assert.notEqual(root,await realpath(state.root));
  for (const c of task.tools.approvedCommands) if (c.cwd === task.root) c.cwd = root;
  task.root = root;
  const proof = await campaignPytestCheck(task, step, manifest.candidate, undefined, () => ({timeout:120000}));
  console.log(JSON.stringify({source,receipt,files:manifest.paths,status:proof.status,reason:proof.reason,
    passed:proof.execution?.passed,incomplete:proof.execution?.incomplete,requiredNode,
    requiredPassed:proof.execution?.passedNames?.includes(requiredNode)}));
  if (proof.status !== 'PASS') console.error(proof.data);
  assert.equal(proof.status, 'PASS');
  assert.equal(proof.execution.incomplete, false);
  assert.equal(proof.execution.passed, Number(count));
  assert.ok(proof.execution.passedNames.includes(requiredNode),requiredNode);
} finally { await rm(cache, {recursive:true,force:true}); }
