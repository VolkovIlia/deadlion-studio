import assert from 'node:assert/strict';
import test from 'node:test';
import {campaign} from './campaign-replay-fixture.mjs';
import {read} from '../plugins/deadlion/omp/evidence.mjs';
import {outcome} from '../plugins/deadlion/omp/task-input.mjs';
import {recoveryDecision,recoveryMessage} from '../plugins/deadlion/omp/recovery.mjs';

const step={id:'T18',change:'Reuse the phase mapping',scope:['service.py'],test:'Keep the refreshed phase',verify:'python -m pytest -q tests/test_service.py'};
function task(report){return {autonomous:true,refactor:{step,id:step.id},goal:'Implement the plan',last:report};}
test('a failing native test asks the owner to repair the current implementation, not reconfigure verification',()=>{
  const t=task({status:'FAIL',receipt:'gate.json',source:'candidate',failures:[{name:'plan: T18 Verify 1',status:'FAIL',failureKind:'TEST_ASSERTION',reason:'tests/test_service.py::test_phase: expected correct phase'}]});
  t.last.failures.unshift({name:'functional verification',status:'NOT VERIFIED',missing:[{path:'service.py'}]});
  const record=recoveryDecision(t,t.last);assert.equal(record.strategy,'CORRECT');
  const msg=recoveryMessage(t,record);for(const s of ['T18','tests/test_service.py::test_phase','service.py','Keep the refreshed phase'])assert.ok(msg.includes(s),msg);
  assert.doesNotMatch(msg,/operator|import_receipt/i);
});
test('an invalidated verifier result cannot direct a repair based on an earlier test failure',()=>{
  const t=task({status:'BLOCKED',failures:[{name:'plan: T18 Verify 1',status:'FAIL',failureKind:'TEST_ASSERTION'},
    {name:'verification',status:'BLOCKED',reason:'protected input changed'}]});
  assert.equal(recoveryDecision(t,t.last).reason,'protected input changed');
});
test('a checked but unimplemented reserved milestone returns to its registered change, not replanning',()=>{
  const t=task({status:'NOT VERIFIED',source:'baseline',receiptScope:{kind:'UNCHANGED_CHECKOUT'},failures:[{name:'milestone changes',status:'NOT VERIFIED',reason:'No changes from the milestone checkpoint'}]});
  const record=recoveryDecision(t,t.last);assert.equal(record.strategy,'CORRECT');
  assert.match(recoveryMessage(t,record),/Reuse the phase mapping/);
});
test('automatic pending state is persisted for the supervisor without issuing an operator warning',async t=>{
  const f=await campaign(t,{single:true}),notices=[];f.ctx.ui={notify:(...args)=>notices.push(args)};
  const a=f.attempt; a.state='PENDING';a.last={status:'NOT VERIFIED',operation:{id:'one-job',state:'PENDING'},reason:'The controller is collecting the operation.'};
  await outcome(a,f.ctx);await outcome(a,f.ctx);assert.deepEqual(notices,[]);
  assert.equal((await read(process.env.DL_VERDICT_FILE)).report.operation.id,'one-job');
  a.autonomous=false;await outcome(a,f.ctx);assert.equal(notices.length,1);
});
