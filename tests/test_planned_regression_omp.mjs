import assert from 'node:assert/strict';
import test from 'node:test';
import {revisionContext,revisionDeficit} from '../plugins/deadlion/omp/pytest-campaign.mjs';

const file='tests/test_factory.py', src='factory.py', testPath=/^tests\//;
const check={name:'T97 Verify 1',type:'functional',campaignCatalog:true,scope:[src,file],
  argv:['python3','-m','pytest','-q',file]};
const task={catalogRevision:'grant',refactor:{id:'T97',step:{scope:[src,file]}},policy:{checks:[check]}};
const baseline={files:{[src]:[null,[33188,'before']]}};
const candidate={files:{[src]:[null,[33188,'after']],[file]:[null,[33188,'suite']]}};

function deficit(task,paths,final){
  const ctx=revisionContext(task,baseline,candidate,paths,testPath,final);
  const checks=[];revisionDeficit(ctx,checks);return checks;
}

test('a candidate-only pass cannot accept a planned new pytest module instead of a differential proof',()=>{
  for(const paths of [[src,file],[file]]){
    const checks=deficit(task,paths);
    assert.equal(checks[0]?.status,'NOT VERIFIED');assert.ok(checks[0].reason.includes(file));
  }
});

test('a test-only milestone and a final comparison of a legacy campaign do not invent an original run',()=>{
  const testsOnly={...task,refactor:{id:'T97',step:{scope:[file]}}};
  assert.deepEqual(deficit(testsOnly,[file]),[]);
  const final={...task,refactor:undefined,refactorFinal:'final'};
  assert.deepEqual(deficit(final,[src,file],new Map()),[]);
});
