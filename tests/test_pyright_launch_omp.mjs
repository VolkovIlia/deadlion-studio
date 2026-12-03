import assert from 'node:assert/strict';
import test from 'node:test';
import {launchPolicy} from '../plugins/deadlion/omp/pyright-launch.mjs';

const server='/operator/bin/pyright-langserver';
const base={resolvedCommand:server,args:['--stdio']};
test('private Pyright retains active type-checking and severity settings',()=>{
  const analysis={typeCheckingMode:'strict',diagnosticSeverityOverrides:{reportMissingImports:'error'},useLibraryCodeForTypes:false};
  const selected=launchPolicy({...base,settings:{python:{analysis,pythonPath:'/opt/test/bin/python'}}});
  assert.deepEqual(selected,{server,python:'/opt/test/bin/python',analysis});
});
test('incompatible server launch or settings cannot qualify a missing import',()=>{
  for(const delta of [{resolvedCommand:'relative'}, {args:['--node-ipc']}, {env:{PYTHONPATH:'other'}},
    {initializationOptions:{other:true}}, {settings:{pyright:{disableLanguageServices:true}}},
    {settings:{python:{analysis:{extraPaths:['/other']}}}}])assert.equal(launchPolicy({...base,...delta}),undefined);
});
