import assert from 'node:assert/strict';
import test from 'node:test';
import { planCheckProposal, standingPlanChecks } from '../plugins/deadlion/omp/plan-check-proposal.mjs';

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
