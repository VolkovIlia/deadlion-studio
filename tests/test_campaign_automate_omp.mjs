import assert from 'node:assert/strict';
import {copyFile,mkdir,mkdtemp,rm,stat,writeFile} from 'node:fs/promises';
import {dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {read} from '../plugins/deadlion/omp/evidence.mjs';
import test from 'node:test';
import { planCheckProposal, scopedPytestArgv, standingPlanChecks } from '../plugins/deadlion/omp/plan-check-proposal.mjs';
import { changedOriginalProtectedInput, identityPolicy, policyIdentityHash } from '../plugins/deadlion/omp/campaign-check-catalog.mjs';
import { baseCampaignPolicy } from '../plugins/deadlion/omp/campaign-check-catalog.mjs';
import { unbindWithdrawnGrant } from '../plugins/deadlion/omp/campaign-automation.mjs';
import { unbindCachedGrant } from '../plugins/deadlion/omp/task-verification.mjs';
import { repinApprovedCommand } from '../plugins/deadlion/omp/requalify.mjs';
import { launchProposal } from '../plugins/deadlion/omp/campaign-bootstrap.mjs';

const step = (id, verify, scope = ['src/lib.py']) => ({id, verify, scope, test:'Assert the public response.', checks:[]});
const steps = (...rows) => Object.fromEntries(rows.map(row => [row.id,row]));

test('author concrete commands for every registered step without executing its Verify text', () => {
  const runner = '/opt/fixture/bin/python';
  const policy = {checks:[{name:'inventory',type:'functional',scope:['inventory'],argv:[runner,'-m','pytest','-q','tests/test_inventory.py']}]};
  const rows = steps(step('T1','python -m pytest -q tests/test_inventory.py',['inventory']),
    step('T2',`python -m pytest -n0 -q tests/test_api.py::TestAPI -k 'save or update' && bash scripts/gate.sh contracts`),
    step('T3','npm --prefix frontend test -- tests/unit/list.spec.js',['frontend/list.js']),
    step('T4','python tests/audit.py check',['reports/audit.jsonl']));
  const {catalog, unsupported} = planCheckProposal(rows,policy);
  assert.deepEqual(unsupported, []);
  assert.deepEqual(catalog.map(x=>[x.milestones,x.type,x.argv]), [
    [['T2'],'functional',[runner,'-m','pytest','-n0','-q','tests/test_api.py::TestAPI','-k','save or update']],
    [['T2'],'artifact',['bash','scripts/gate.sh','contracts']],
    [['T3'],'functional',['npm','--prefix','frontend','test','--','tests/unit/list.spec.js']],
    [['T4'],'artifact',[runner,'tests/audit.py','check']],
  ]);
  assert.deepEqual(catalog[2].scope,['frontend/list.js']);
});

for (const verify of ['bash -c "echo ok"', 'python -m pytest -q ../outside.py',
  'python -m pytest -q tests/test_a.py; echo ok', 'python -m pytest -q tests/test_a.py && false',
  'node --test $(touch file)', 'npm --prefix ../x test -- tests/x.js', 'just check everything'])
  test('do not grant a partial or shell-expanded command: '+verify, () => {
    const proposal = planCheckProposal(steps(step('T2',verify)),{});
    assert.deepEqual(proposal.catalog, []);
    assert.ok(proposal.unsupported[0].includes('T2'));
  });

test('the executed scoped pytest command resets repository addopts exactly once', () => {
  const argv = ['python','-m','pytest','-n0','-q','tests/test_api.py'];
  const once = scopedPytestArgv(argv);
  assert.deepEqual(once, ['python','-m','pytest','-o','addopts=','-n0','-q','tests/test_api.py']);
  assert.deepEqual(scopedPytestArgv(once), once);
  assert.deepEqual(scopedPytestArgv(['node','--test','x.js']), ['node','--test','x.js']);
});

test('a check bound under an older grant never suppresses its own proposal', () => {
  const bound={name:'T1 Verify 1',type:'functional',campaignCatalog:true,scope:['src/lib.py'],
    argv:['python','-m','pytest','-q','tests/test_lib.py']};
  const {catalog}=planCheckProposal(steps(step('T1','python -m pytest -q tests/test_lib.py')),{checks:[bound]});
  assert.deepEqual(catalog.map(c=>c.milestones), [['T1']]);
});

test('standing consent binds the external policy, exact checkout, plan and script argv', () => {
  const spec = {path:'plan.md', steps:steps(step('T2','python scripts/check.py enforce'))};
  const grant = {root:'/repo',plan:'plan.md'};
  const task = {root:'/repo',policy:{autonomousPlanChecks:grant},policyFile:'/operator/allowed.json',policyHash:'pinned'};
  for (const other of [{...task,policyFile:null}, {...task,policyHash:null}, {...task,root:'/clone'}])
    assert.equal(standingPlanChecks(other,spec), undefined);
  assert.equal(standingPlanChecks(task,{...spec,path:'other.md'}), undefined);
  assert.equal(standingPlanChecks(task,spec).unsupported.length,1);
  grant.scripts=[['python','scripts/check.py','other']];
  assert.equal(standingPlanChecks(task,spec).unsupported.length,1);
  grant.scripts=[['python','scripts/check.py','enforce']];
  assert.deepEqual(standingPlanChecks(task,spec).unsupported,[]);
});

test('unattended selectors stay inside the frozen component and never delegate host recipes', () => {
  const a='projects/reader', b='projects/writer', file=a+'/tests/test_rollover.py', other=b+'/tests/test_writer.py';
  const files=Object.fromEntries([a+'/Makefile',b+'/Makefile',file,other].map(p=>[p,[['index'],[0o100644,'hash']]]));
  const task={policy:{}}, proposal=(verify,scope=[a+'/reader.py'])=>
    launchProposal(task,{path:'plan.md',steps:steps(step('T4',verify,scope))},{files});
  const grant=proposal('pytest -q '+file+'::test_reconnect');
  assert.deepEqual(grant.catalog[0].argv,['python3','-m','pytest','-q',file+'::test_reconnect']);
  assert.equal(grant.unsupported.length,0);
  for(const cmd of ['pytest '+other,'pytest '+a+'/tests/test_missing.py','make -C '+a+' test','npm test',
    'node --test '+a+'/tests/test_prod.js','bash scripts/deploy.sh'])
    assert.ok(proposal(cmd).unsupported.length,cmd);
  assert.ok(proposal('pytest '+file,['.']).unsupported.length);
  task.policy={setupApproval:'pinned',checks:[{name:'reader',type:'functional',scope:[a],cwd:a,argv:['make','test'],requireTestCount:true}]};
  const approved=proposal('make -C '+a+' test');
  assert.deepEqual(approved.catalog,[]); // Execute the pinned policy, not a second recipe from the plan.
  assert.deepEqual(approved.suites[0].testFiles,[file]);
  assert.ok(proposal('make -C '+b+' test').unsupported.length);
  assert.ok(proposal('npm test').unsupported.length);
  const rootTest='tests/test_cli.py';
  files[rootTest]=[['index'],[0o100644,'root-test']];
  const local=proposal('pytest '+rootTest,['cli.py']);
  assert.deepEqual(local.catalog[0].scope,['cli.py']);
  assert.deepEqual(local.suites[0].testFiles,[rootTest]);
  assert.ok(proposal('pytest '+rootTest).unsupported.length);
  assert.ok(proposal('pytest '+file,['cli.py']).unsupported.length);
  assert.ok(proposal('pytest '+rootTest,['projects']).unsupported.length);
  assert.ok(proposal('npm test',['cli.py']).unsupported.length);
  task.policyFile='/operator/policy';
  task.policy={checks:[{name:'w',type:'functional',scope:[b],argv:['make','test'],cwd:b}]};
  assert.ok(proposal('pytest '+file).unsupported.length);
});

test('a refused whole pipeline cannot block an independent scoped bootstrap',()=>{
  const file='tests/test_reader.py', baseline={files:{[file]:[['index'],[0o100644,'original']]}};
  const stages=steps(step('T4','pytest '+file),step('T5','npm test'),step('T6','pytest '+file+' && sh scripts/deploy.sh'));
  const p=launchProposal({policy:{}},{path:'plan.md',steps:stages},baseline);
  assert.deepEqual(p.unsupported,[]);
  assert.deepEqual(p.catalog.map(c=>c.milestones),[['T4']]);
  assert.deepEqual(p.suites[0].milestones,['T4']);
  assert.match(p.refusals.T5.join(' '),/npm test/);
  assert.match(p.refusals.T6.join(' '),/deploy.sh/);
});

test('a withdrawn grant unbinds the task before any policy comparison', async t => {
  const directory=await mkdtemp(join(tmpdir(),'dl-unbind-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const task={directory,id:'bound',catalogRevision:'old-grant',catalogSelection:'old-selection',
    policy:{checks:[{name:'old T98',campaignCatalog:true}],campaignGrant:'old-grant',campaignBindings:'old-binding',tests:['test']}};
  assert.equal(await unbindWithdrawnGrant(task,{checkCatalog:{challenge:'new-grant'}}),true);
  assert.equal(task.catalogRevision,undefined);assert.equal(task.catalogSelection,undefined);
  assert.equal(task.policy.campaignGrant,undefined);assert.equal(task.policy.campaignBindings,undefined);
  assert.deepEqual(task.policy.checks,[]);assert.deepEqual(task.policy.tests,['test']);
  const saved=await read(join(directory,'task.json'));
  assert.equal(saved.catalogRevision,undefined);assert.deepEqual(saved.policy.checks,[]);
  task.catalogRevision='current';task.catalogSelection='selection';
  assert.equal(await unbindWithdrawnGrant(task,{checkCatalog:{challenge:'current'}}),false);
  assert.equal(task.catalogRevision,'current');
  assert.equal(await unbindWithdrawnGrant(task,{}),true);
  assert.equal(task.catalogRevision,undefined);
});

test('a cached task binding follows the campaign grant on disk', async t => {
  const root=await mkdtemp(join(tmpdir(),'dl-cache-grant-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const campaign=join(root,'campaign'), directory=join(root,'task');await mkdir(campaign);await mkdir(directory);
  const task={directory,id:'cached',catalogRevision:'old-grant',catalogSelection:'old-selection',
    refactor:{directory:campaign},policy:{checks:[{name:'old T98',campaignCatalog:true}],campaignGrant:'old-grant'}};
  await writeFile(join(campaign,'plan-state.json'),JSON.stringify({checkCatalog:{challenge:'new-grant'}}));
  assert.equal(await unbindCachedGrant(task),true);
  assert.equal(task.catalogRevision,undefined);assert.equal(task.policy.campaignGrant,undefined);
  assert.equal((await read(join(directory,'task.json'))).catalogRevision,undefined);
  task.catalogRevision='new-grant';
  await writeFile(join(campaign,'plan-state.json'),JSON.stringify({checkCatalog:{challenge:'new-grant'}}));
  assert.equal(await unbindCachedGrant(task),false);
  assert.equal(task.catalogRevision,'new-grant');
  await writeFile(join(campaign,'plan-state.json'),'{}');
  assert.equal(await unbindCachedGrant(task),true);
  assert.equal(task.catalogRevision,undefined);
});

test('an approved runner no longer named by the operator policy is re-pinned', async t => {
  const base=await mkdtemp(join(tmpdir(),'dl-policy-runner-'));t.after(()=>rm(base,{recursive:true,force:true}));
  const root=join(base,'repo'),directory=join(base,'task'),old=join(base,'old-python'),next=join(base,'venv/bin/python');
  await mkdir(join(root,'tests'),{recursive:true});await mkdir(directory);await mkdir(dirname(next),{recursive:true});
  await writeFile(join(root,'tests/x.py'),'def test_x(): assert True\n');
  await copyFile('/usr/bin/true',old);await copyFile('/usr/bin/true',next);
  const policyFile=join(base,'policy.json');
  await writeFile(policyFile,JSON.stringify({checks:[{name:'T1 runner',type:'functional',scope:['tests/x.py'],
    argv:[next,'-m','pytest','tests/x.py']}]}));
  const previous=Object.fromEntries(['DL_ENGINEERING_POLICY','XDG_STATE_HOME'].map(key=>[key,process.env[key]]));
  process.env.DL_ENGINEERING_POLICY=policyFile;process.env.XDG_STATE_HOME=join(base,'state');
  t.after(()=>{for(const [key,value] of Object.entries(previous))if(value===undefined)delete process.env[key];else process.env[key]=value;});
  const identity=async path=>{const info=await stat(path,{bigint:true});return [info.dev,info.ino,info.size,info.ctimeNs].map(Number);};
  const check={name:'T1 runner',type:'functional',scope:['tests/x.py'],argv:[old,'-m','pytest','tests/x.py']};
  const tools={core:'core',integration:'integration',tools:{},configs:[],protected:[old],
    approvedCommands:[{command:old,cwd:root,path:old}],inputs:{[old]:await identity(old)}};
  const task={root,directory,refactor:{campaign:'campaign',id:'T1'},baselineHash:'baseline',policy:{checks:[check]},tools};
  const after=await repinApprovedCommand(task,tools,{});
  assert.ok(after,'the unnamed command is replaced');
  assert.deepEqual(task.policy.checks[0].argv,[next,'-m','pytest','tests/x.py']);
  assert.equal(task.policy.checks[0].argv[0],next);
  assert.equal(after.inputs[old],undefined);assert.ok(after.inputs[next]);
  assert.equal(after.approvedCommands[0].path,next);
  assert.equal(after.protected.includes(old),false);assert.equal(after.protected.includes(next),true);
  assert.equal((await read(join(directory,'task.json'))).policy.checks[0].argv[0],next);
});

test('policy identity is independent of the interpreter path', () => {
  const system={checks:[{name:'runner',argv:['/usr/bin/python3','-m','pytest','tests/x.py'],scope:['tests/x.py']}],
    tests:['/usr/bin/python3','-m','pytest','tests/x.py']};
  const venv={checks:[{name:'runner',argv:['/tmp/taska-audit.Sfs5kJaD/venv/bin/python','-m','pytest','tests/x.py'],scope:['tests/x.py']}],
    tests:['/tmp/taska-audit.Sfs5kJaD/venv/bin/python','-m','pytest','tests/x.py']};
  assert.deepEqual(identityPolicy(system),identityPolicy(venv));
  assert.equal(policyIdentityHash(system),policyIdentityHash(venv));
});

test('the bind policy comparison ignores interpreter paths and torn grant fields', () => {
  const origin={policy:{checks:[{name:'runner',argv:['/usr/bin/python3','-m','pytest']}],campaignGrant:'old'}};
  const task={policy:{checks:[{name:'runner',argv:['/tmp/taska-audit.Sfs5kJaD/venv/bin/python','-m','pytest']}],
    campaignGrant:'stale',campaignBindings:'stale'}};
  assert.equal(JSON.stringify(identityPolicy(baseCampaignPolicy(task))),
    JSON.stringify(identityPolicy(baseCampaignPolicy(origin))));
});

test('an approved interpreter identity is re-pinnable while an oracle stays frozen', () => {
  const origin={tools:{protected:['/tmp/taska-audit.Sfs5kJaD/venv/bin/python','oracle.txt'],
    approvedCommands:[{command:'/tmp/taska-audit.Sfs5kJaD/venv/bin/python',path:'/tmp/taska-audit.Sfs5kJaD/venv/bin/python'}],
    inputs:{'/tmp/taska-audit.Sfs5kJaD/venv/bin/python':[1,2,3,4],'oracle.txt':'hash'}}};
  assert.equal(changedOriginalProtectedInput(origin,{inputs:{'/tmp/taska-audit.Sfs5kJaD/venv/bin/python':[9,9,9,9],'oracle.txt':'hash'}}),undefined);
  assert.equal(changedOriginalProtectedInput(origin,{inputs:{'/tmp/taska-audit.Sfs5kJaD/venv/bin/python':[9,9,9,9],'oracle.txt':'other'}}),'oracle.txt');
});
