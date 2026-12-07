import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {chmod,mkdir,mkdtemp,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import test from 'node:test';
import {digest,snapshot} from '../plugins/deadlion/omp/evidence.mjs';
import {interfaceProposal,attachInterfaceApproval,witnessProjections} from '../plugins/deadlion/omp/interface-witness.mjs';

const hash=value=>digest(JSON.stringify(value));
const artifact='tests/contracts/openapi.json', producer='tests/contracts/test_openapi.py';
const consumer='ui/tests/button.spec.js', manifest='ui/package.json';
const components={'.':'T4 Verify 1',ui:'T19 Verify 1'};
const spec={milestone:'T4',path:artifact,components};
const catalog=[{name:components['.'],type:'functional',argv:['python3','-m','pytest','-n0','-q',producer,'-k','workflow or inversion'],cwd:'.',scope:[artifact,producer],milestones:['T4']},
  {name:components.ui,type:'functional',argv:['npm','--prefix','ui','test','--','tests/button.spec.js'],cwd:'.',scope:['ui/button.js'],milestones:['T19']}];
const entries=()=>structuredClone(catalog);
const step=(id,scope)=>({id,scope,depends:[]});
async function fixture(t,{scripts={test:'vitest run'},checks=entries(),scope=[artifact,producer]}={}){
  const root=await mkdtemp(join(tmpdir(),'interface-witness-')); t.after(()=>rm(root,{recursive:true,force:true}));
  const files={'pyproject.toml':'', [manifest]:JSON.stringify({scripts}),[artifact]:'{}',[producer]:'def test_workflow(): assert True\n',
    [consumer]:'test("button",()=>expect(true).toBe(true))','ui/button.js':'','tests/ui/test_button.py':'','schemas/other.json':'{}'};
  for(const [path,bytes] of Object.entries(files)){
    await mkdir(dirname(join(root,path)),{recursive:true});await writeFile(join(root,path),bytes);
  }
  execFileSync('git',['init','-q',root]);execFileSync('git',['-C',root,'add','.']);
  const steps={T4:step('T4',scope),T19:step('T19',['ui/button.js'])};
  const tree=await snapshot(root), checkpoint=hash(tree), planHash=hash(steps);
  const current={id:'campaign',baseline:checkpoint,checkpoint,root,revision:1,planHash,steps,results:{}};
  const revision={campaign:current.id,root,baseline:checkpoint,planHash,checkpoint,revision:1,catalog:checks,
    reservedNames:[],unavailable:[],declarations:Object.fromEntries(Object.values(steps).map(({depends,...s})=>[s.id,hash(s)])),
    pins:checks.map(c=>({executable:{path:'/usr/bin/'+c.argv[0],real:'/usr/bin/'+c.argv[0]},files:c.argv[0]==='npm'?{[manifest]:tree.files[manifest][1]}:{}}))};
  current.checkCatalog={revision,challenge:hash(revision)};
  return {root,tree,current};
}
const preview=(f,change={})=>interfaceProposal(f.current,f.tree,{...spec,...change});
async function approve(f){const p=await preview(f);attachInterfaceApproval(f.current,p,p.challenge);return p;}
function select(f,tree=f.tree,ids=['T4']){return witnessProjections(f.current,ids.map(id=>f.current.steps[id]),tree);}

test('checkout witness approval projects exact original commands only for the target; consumed receipts remain selectable',async t=>{
  const f=await fixture(t), before=structuredClone(f.current), p=await preview(f);
  assert.deepEqual(f.current,before);assert.deepEqual(await select(f),[]);
  assert.throws(()=>attachInterfaceApproval(f.current,p,'not the reviewed challenge'));
  attachInterfaceApproval(f.current,p,p.challenge);
  f.current.results.T4={receipt:'/already/accepted'};f.current.checkpoint='advanced';
  await assert.rejects(preview(f));assert.deepEqual(await select(f,f.tree,['T19']),[]);
  const rows=await select(f,f.tree,['T4','T19']);
  assert.deepEqual(rows.map(({index,component,path,entry})=>[index,component,path,entry.argv,entry.scope]),
    [[0,'.',artifact,catalog[0].argv,catalog[0].scope],[1,'ui',artifact,catalog[1].argv,[artifact]]]);
  assert.equal(rows[0].entry.name,components['.']);assert.notEqual(rows[1].entry.name,components.ui);
  assert.deepEqual(f.current.checkCatalog,before.checkCatalog);
});

test('only exact original target, full component set, and target-own producer qualify',async t=>{
  const f=await fixture(t);
  for(const change of [{path:'schemas/other.json'},{path:producer},{milestone:'T19'},{milestone:'missing'},
    {components:{'.':components['.']}},{components:{...components,other:components.ui}},
    {components:{...components,ui:components['.']}},{components:{'.':components.ui,ui:components['.']}}])await assert.rejects(preview(f,change));
  const altered=entries();altered[0].milestones=['T19'];
  await assert.rejects(preview(await fixture(t,{checks:altered})));
  for(const path of ['tests/contracts/policy.json','ui/package.json','tests/contracts','tests/contracts/../contracts/openapi.json']){
    const g=await fixture(t,{scope:[path]});await assert.rejects(preview(g,{path}));
  }
});

test('consumer must name tracked regular files under its actual component; broad or aliased commands cannot attest',async t=>{
  for(const argv of [['python3','-m','pytest','tests/ui/test_button.py'],['npm','--prefix','ui','test'],
    ['npm','--prefix','ui','test','--','tests/missing.spec.js'],['npm','--prefix','ui','test','--','./tests/button.spec.js'],
    ['npm','--prefix','ui','test','--','tests/*.spec.js'],['node','-e','console.log("1 passed")']]){
    const checks=entries();checks[1].argv=argv;await assert.rejects(preview(await fixture(t,{checks})));
  }
  for(const scripts of [{test:'echo 1 passed'},{test:'vitest run',pretest:'echo 1 passed'},{test:'vitest run || true'},{}])
    await assert.rejects(preview(await fixture(t,{scripts})));
  const f=await fixture(t);await rm(join(f.root,consumer));await symlink('../button.js',join(f.root,consumer));
  f.tree=await snapshot(f.root);f.current.checkpoint=hash(f.tree);await assert.rejects(preview(f));
});

test('approval is stale after checkpoint, plan or history changes; approval chain tampering fails closed',async t=>{
  const f=await fixture(t), proposal=await preview(f);
  f.current.revision++;assert.throws(()=>attachInterfaceApproval(f.current,proposal,proposal.challenge));f.current.revision--;
  f.current.steps.T4.scope.push('other');await assert.rejects(preview(f));f.current.steps.T4.scope.pop();
  f.current.checkpoint='moved';assert.throws(()=>attachInterfaceApproval(f.current,proposal,proposal.challenge));f.current.checkpoint=hash(f.tree);
  attachInterfaceApproval(f.current,proposal,proposal.challenge);
  assert.throws(()=>attachInterfaceApproval(f.current,proposal,proposal.challenge));
  await assert.rejects(preview(f));
  f.current.interfaceApprovals[0].revision.members[1].index=0;await assert.rejects(select(f));
});

test('candidate replay permits only stage-owned pytest source changes; mode, consumer and package pins cannot drift',async t=>{
  const f=await fixture(t);await approve(f);
  await writeFile(join(f.root,producer),'def test_inversion(): assert 2 + 2 == 4\n');
  const [owner]=await select(f,await snapshot(f.root));
  assert.equal(owner.entry.name,components['.']);
  assert.deepEqual(owner.fixturePins,[{path:producer,file:f.tree.files[producer][1],mutable:true}]);
  await chmod(join(f.root,producer),0o755);await assert.rejects(select(f,await snapshot(f.root)));
  await chmod(join(f.root,producer),0o644);f.current.results.T4={receipt:'accepted'};
  await writeFile(join(f.root,consumer),'test("empty",()=>{})');await assert.rejects(select(f,await snapshot(f.root)));
  const g=await fixture(t,{scope:[artifact]});await approve(g);await writeFile(join(g.root,producer),'');await assert.rejects(select(g,await snapshot(g.root)));
  const h=await fixture(t);await approve(h);await writeFile(join(h.root,manifest),'{"scripts":{"test":"true"}}');await assert.rejects(select(h,await snapshot(h.root)));
});

test('two artifacts cannot issue two witness descriptions for one target check',async t=>{
  const checks=entries(), second='schemas/other.json';
  checks[0].scope.push(second);
  const f=await fixture(t,{checks,scope:checks[0].scope});
  await approve(f);await assert.rejects(preview(f,{path:second}),/conflict|already/i);
});

test('exact npm selectors cannot resolve ambiguously through a substring filter',async t=>{
  const f=await fixture(t), extra=join(f.root,'ui/other/tests/button.spec.js');
  await mkdir(dirname(extra),{recursive:true});await writeFile(extra,'test("other",()=>{})');
  execFileSync('git',['-C',f.root,'add','.']);f.tree=await snapshot(f.root);f.current.checkpoint=hash(f.tree);
  await assert.rejects(preview(f),/ambiguous/i);
});

test('later prerequisite-only revision retains approval; changing a donor declaration does not',async t=>{
  const f=await fixture(t);await approve(f);
  f.current.steps.T4.depends=['T21'];f.current.steps.T21=step('T21',[producer]);
  f.current.revision++;f.current.planHash=hash(f.current.steps);
  assert.deepEqual((await select(f)).map(r=>r.index),[0,1]);
  f.current.steps.T19.scope.push('foreign');f.current.planHash=hash(f.current.steps);
  await assert.rejects(select(f),/unchanged milestone/);
});

test('a recomputed digest of unvalidated member indices is not an approval proposal',async t=>{
  const f=await fixture(t), proposal=await preview(f);
  proposal.revision.members[1].index=0;proposal.challenge=hash(proposal.revision);
  assert.throws(()=>attachInterfaceApproval(f.current,proposal,proposal.challenge),/proposal/);
  assert.equal(f.current.interfaceApprovals,undefined);
});

test('witness for an existing public artifact does not silently cover its disappearance',async t=>{
  const f=await fixture(t);await approve(f);await rm(join(f.root,artifact));
  await assert.rejects(select(f,await snapshot(f.root)),/artifact/i);
});

test('an approval survives a policy-preserving grant rebase through the lineage',async t=>{
  const f=await fixture(t),p=await approve(f);
  const old=f.current.checkCatalog.challenge;
  const rebuilt=structuredClone(f.current.checkCatalog.revision);rebuilt.unavailable=['rebuilt from the same policy'];
  f.current.checkCatalog={revision:rebuilt,challenge:hash(rebuilt)};
  f.current.grantLineage=[old];
  assert.equal((await select(f,f.tree,['T4','T19'])).length,2);
  f.current.grantLineage=[];
  await assert.rejects(select(f,f.tree,['T4','T19']));
  f.current.grantRebaseResolved={previous:old,challenge:hash(rebuilt)};
  assert.equal((await select(f,f.tree,['T4','T19'])).length,2);
});

test('lineage is backfilled from approvals issued before lineage tracking',async t=>{
  const f=await fixture(t),p=await approve(f);
  const old=f.current.checkCatalog.challenge;
  const rebuilt=structuredClone(f.current.checkCatalog.revision);rebuilt.unavailable=['later rebase'];
  f.current.checkCatalog={revision:rebuilt,challenge:hash(rebuilt)};
  delete f.current.grantLineage;delete f.current.grantRebaseResolved;
  await assert.rejects(select(f,f.tree,['T4','T19']));
  const {backfillGrantLineage}=await import('../plugins/deadlion/omp/campaign-check-catalog.mjs');
  assert.equal(backfillGrantLineage(f.current),true);
  assert.deepEqual(f.current.grantLineage,[old]);
  assert.equal((await select(f,f.tree,['T4','T19'])).length,2);
});

test('a component witness over granted checks needs no new permission',async t=>{
  const f=await fixture(t);
  const {selfAuthorizedChecks}=await import('../plugins/deadlion/omp/campaign-review.mjs');
  const granted=f.current.checkCatalog.revision.catalog;
  assert.equal(selfAuthorizedChecks(f.current,structuredClone(granted)),true);
  const altered=structuredClone(granted);altered[0].argv=[...altered[0].argv,'--maxfail=1'];
  assert.equal(selfAuthorizedChecks(f.current,altered),false);
  const widened=structuredClone(granted);widened[0].scope=['.'];
  assert.equal(selfAuthorizedChecks(f.current,widened),false);
});

test('a target-owned new witness test is approved as absence and accepted when created',async t=>{
  const f=await fixture(t);
  await rm(join(f.root,producer));
  const tree=await snapshot(f.root);
  f.tree=tree;f.current.checkpoint=hash(tree);
  const proposal=await preview(f);
  assert.equal(proposal.revision.members[0].fixtures[0].file,null);
  attachInterfaceApproval(f.current,proposal,proposal.challenge);
  await writeFile(join(f.root,producer),'def test_workflow(): assert 2 + 2 == 4\n');
  const rows=await select(f,await snapshot(f.root));
  assert.equal(rows.length,2);
  assert.deepEqual(rows[0].fixturePins,[{path:producer,file:null,mutable:true}]);
});

test('an approval survives a grant rebase with different catalog positions',async t=>{
  const f=await fixture(t);await approve(f);
  const old=f.current.checkCatalog;
  const revision=structuredClone(old.revision);
  revision.catalog=[...revision.catalog].reverse();revision.pins=[...revision.pins].reverse();
  f.current.checkCatalog={revision,challenge:hash(revision)};
  f.current.grantLineage=[old.challenge];
  const rows=await select(f);
  assert.equal(rows.length,2);
});

test('a proposal reviewed under a prior grant attaches after a lineage rebase',async t=>{
  const f=await fixture(t),proposal=await preview(f);
  const old=f.current.checkCatalog,revision=structuredClone(old.revision);
  revision.catalog=[...revision.catalog].reverse();revision.pins=[...revision.pins].reverse();
  f.current.checkCatalog={revision,challenge:hash(revision)};
  f.current.grantLineage=[old.challenge];
  attachInterfaceApproval(f.current,proposal,proposal.challenge);
  assert.equal(f.current.interfaceApprovals.length,1);
  const rows=await select(f);
  assert.equal(rows.length,2);
});

test('an untracked test created in the milestone scope is a candidate fixture',async t=>{
  const target='tests/contracts/test_new_witness.py';
  const checks=entries();
  checks[0].argv[5]=target;checks[0].scope=[artifact,target];
  const f=await fixture(t,{checks,scope:[artifact,target]});
  const proposal=await preview(f);
  attachInterfaceApproval(f.current,proposal,proposal.challenge);
  await writeFile(join(f.root,target),'def test_workflow(): assert True\n');
  const rows=await select(f,await snapshot(f.root));
  assert.equal(rows.length,2);
  assert.equal(rows[0].fixturePins[0].file,null);
});
