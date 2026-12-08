import {readFile,realpath} from 'node:fs/promises';
import {basename,dirname,isAbsolute,join,normalize} from 'node:path';
import {validateArtifactTargets} from './catalog-artifacts.mjs';
import {catalogRevision} from './campaign-check-catalog.mjs';
import {declaration} from './catalog-prerequisites.mjs';
import {areaClassifier,componentManifest,interfaceWitnessPath,scopeList} from './coverage.mjs';
import {digest,read} from './evidence.mjs';
import {campaignWorkspace} from './refactor-state.mjs';
import {executedInterfaceWitness} from './coverage.mjs';
import {supportedPytestArgs} from './plan-check-proposal.mjs';

const hash=value=>digest(JSON.stringify(value));
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const plain=value=>value && [null,Object.prototype].includes(Object.getPrototypeOf(value));
const exact=path=>scopeList([path]) && /^[\w][\w./-]*$/.test(path) && !path.split('/').includes('.git');
const pythonTest=/(?:^|\/)(?:test_[\w.-]+|[\w.-]+_test)\.py$/;
const jsTest=/(?:^|\/)[\w.-]+[.-](?:spec|test)\.[cm]?[jt]sx?$/;
const runners=new Set(['vitest run','node --test','jest --runTestsByPath','jest --runInBand --runTestsByPath']);
const refuse=reason=>{throw new Error('Interface witness: '+reason);};
// Never attach deserialized member pins; confirmation rebuilds them from the checkout.
const prepared=new WeakMap();

function authority(current){
  const grant=catalogRevision(current);
  if(!grant || hash(current.steps)!==current.planHash)refuse('registered plan or catalog fingerprint changed');
  return grant;
}

function original(current,grant,id){
  const step=Object.hasOwn(current.steps,id) && current.steps[id];
  if(!step || grant.declarations[id]!==declaration(step))refuse('expected an original unchanged milestone: '+id);
  return step;
}

function binding(current){
  const grant=current.checkCatalog;
  return {campaign:current.id,root:current.root,baseline:current.baseline,grant:grant.challenge,
    revision:current.revision,planHash:current.planHash,checkpoint:current.checkpoint,
    history:current.interfaceApprovalHash??null,prerequisites:grant.prerequisiteHash??null,
    bindings:grant.bindingHash??null,policies:hash(current.artifactPolicy??null)};
}

function reserveNames(names,members){
  for(const {executionName} of members){
    if(names.has(executionName))refuse('conflicting witness description for '+executionName);
    names.add(executionName);
  }
}

function records(current){
  const rows=current.interfaceApprovals??[], seen=new Set(), names=new Set();
  // Approvals name the grant they were reviewed under. A policy-preserving
  // rebase keeps that grant in the lineage, so earlier approvals stay valid.
  const grants=new Set([current.checkCatalog?.challenge,...(current.grantLineage??[]),
    current.grantRebaseResolved?.previous].filter(Boolean));
  let previous=null;
  for(const {revision:r,challenge} of rows){
    const key=JSON.stringify([r.milestone,r.path]);
    if(seen.has(key) || challenge!==hash(r) || r.history!==previous || r.campaign!==current.id || r.root!==current.root ||
        r.baseline!==current.baseline || !grants.has(r.grant) || r.revision>current.revision ||
        r.revision===current.revision && r.planHash!==current.planHash)refuse('approval history or fingerprint changed');
    reserveNames(names,r.members);
    seen.add(key);previous=challenge;
  }
  if(previous!==(current.interfaceApprovalHash??null))refuse('approval history is incomplete');
  return rows;
}

function fresh(current,request){
  const grant=authority(current), step=original(current,grant,request.milestone);
  if(Object.hasOwn(current.results??{},step.id))refuse('approval requires an unfinished milestone');
  if(records(current).some(({revision:r})=>r.milestone===step.id && r.path===request.path))refuse('already approved');
  return grant;
}

function tracked(tree,path){
  const [index,file]=Object.hasOwn(tree.files,path) ? tree.files[path] : [];
  if(index?.length!==1 || !/^100(?:644|755) [a-f0-9]{40,64} 0$/.test(index[0]) ||
      !Number.isInteger(file?.[0]) || (file[0]&0o170000)!==0o100000 || !/^[a-f0-9]{64}$/.test(file[1]))
    refuse('expected an existing tracked regular file: '+path);
  return file;
}

function pytestArguments([program,...args]){
  const cmd=basename(program);
  if(program!==cmd && (!isAbsolute(program) || normalize(program)!==program))return;
  if(cmd==='pytest')return args;
  if(/^python(?:3(?:\.\d+)?)?$/.test(cmd) && args[0]==='-m' && args[1]==='pytest')return args.slice(2);
}

function pytestFiles(entry){
  const native=pytestArguments(entry.argv);
  if(!native || !supportedPytestArgs(native))return;
  const files=[];
  for(let i=0;i<native.length;i++){
    if(native[i]==='-k' || native[i]==='-o'){i++;continue;}
    if(native[i].startsWith('-'))continue;
    const file=native[i].split('::',1)[0];
    if(!exact(file) || !pythonTest.test(file))refuse('pytest requires an exact test module');
    files.push(join(entry.cwd??'.',file));
  }
  return files;
}

// Vitest treats even a relative filename as a case-insensitive substring
// filter. A second matching module would make that selector ambiguous.
function assertVitestTargets(tree,base,selectors){
  const targets=selectors.map(s=>[join(base,s),s.toLowerCase()]);
  const prefix=base==='.' ? '' : base+'/';
  for(const path of Object.keys(tree.files)){
    if(!path.startsWith(prefix))continue;
    const lower=path.toLowerCase();
    if(targets.some(([target,filter])=>path!==target && lower.includes(filter)))refuse('ambiguous vitest selector: '+path);
  }
}

function npmSelectors(entry,component){
  const [cmd,...args]=entry.argv, prefix=args[0]==='--prefix', offset=prefix?2:0;
  if(cmd!=='npm' || prefix && !exact(args[1]) || args[offset]!=='test' || args[offset+1]!=='--')refuse('expected native pytest or explicit npm test selectors');
  const base=join(entry.cwd??'.',prefix?args[1]:'.'), paths=args.slice(offset+2);
  if(base!==component || !paths.length || paths.some(p=>!exact(p) || !jsTest.test(p)))refuse('expected component-local npm test files');
  return paths;
}

async function npmScript(pin,tree,base){
  const manifest=join(base,'package.json'), file=tracked(tree,manifest), full=join(tree.root,manifest);
  if(!same(pin.files[manifest],file) || await realpath(full)!==full)refuse('approved package manifest changed');
  const bytes=await readFile(full);
  if(digest(bytes)!==file[1])refuse('package manifest differs from snapshot');
  const {scripts}=JSON.parse(bytes);
  if(!plain(scripts) || !runners.has(scripts.test) || Object.hasOwn(scripts,'pretest') || Object.hasOwn(scripts,'posttest'))
    refuse('npm test must invoke a native test runner directly');
  return scripts.test;
}

export async function npmFiles(entry,pin,tree,component){
  const paths=npmSelectors(entry,component);
  if(await npmScript(pin,tree,component)==='vitest run')assertVitestTargets(tree,component,paths);
  return paths.map(p=>join(component,p));
}

function source(current,grant,name){
  const index=grant.catalog.findIndex(c=>c.name===name), entry=grant.catalog[index], pin=grant.pins[index];
  if(!entry || grant.catalog.findIndex((c,i)=>i!==index && c.name===name)!==-1 || !pin?.executable ||
      entry.type!=='functional' || entry.milestones?.length!==1 || entry.invariants || entry.obligations ||
      entry.cwd && entry.cwd!=='.' && !exact(entry.cwd))refuse('expected a unique frozen functional check: '+name);
  original(current,grant,entry.milestones[0]);
  return {entry,index,pin};
}

function projectedName(step,path,component,entry){
  return 'Interface '+step.id+' '+path+' ['+component+']: '+entry.name;
}

function project(current,grant,step,path,component,entry,index){
  if(entry.milestones[0]===step.id){
    if(!entry.scope.includes(path))refuse('target-owned check does not name the artifact');
    return {index,entry,component,path,milestone:step.id};
  }
  const name=projectedName(step,path,component,entry);
  if(grant.reservedNames.includes(name) || [grant.catalog,current.checkCatalog.bindings,
    current.artifactPolicy?.revisions.at(-1)?.after.checks].some(rows=>rows?.some(c=>c.name===name)))refuse('projected check name conflict');
  return {index,entry:{...entry,name,scope:[path],milestones:[step.id]},component,path,milestone:step.id};
}

async function member(current,tree,grant,step,area,classify,component,name){
  const {entry,index,pin}=source(current,grant,name);
  if(component===area.component && entry.milestones[0]!==step.id)refuse('artifact owner requires a target-owned producer check');
  const pytest=pytestFiles(entry), files=pytest??await npmFiles(entry,pin,tree,component), fixtures=[];
  if(!files.length || new Set(files).size!==files.length)refuse('missing or duplicate test selectors');
  for(const path of files){
    if(classify(path).component!==component)refuse('test file belongs to another component: '+path);
    // A test this milestone creates is absent from the checkpoint; it is a
    // target-owned fixture, not a missing borrowed oracle.
    const bytes=tree.files[path]?.[1];
    let present=null;
    if(bytes && Number.isInteger(bytes[0])){
      const index=tree.files[path]?.[0];
      const trackedIndex=Array.isArray(index) && index.length===1 && /^100(?:644|755) [a-f0-9]{40,64} 0$/.test(index[0]);
      // A file this milestone creates is not in the git index yet; its bytes
      // are the candidate pin and the executed run proves them.
      present=trackedIndex?tracked(tree,path):(step.scope.includes(path)?bytes:null);
    }
    if(!present && !step.scope.includes(path))
      refuse('expected an existing tracked regular file: '+path);
    fixtures.push({path,file:present,mutable:!!pytest && step.scope.includes(path)});
  }
  const projection=project(current,grant,step,area.path,component,entry,index);
  return {projection,member:{component,name,index,executionName:projection.entry.name,fixtures}};
}

async function derive(current,tree,grant,{milestone,path,components}){
  const step=original(current,grant,milestone);
  if(!tree.git || tree.root!==current.root || !exact(path) || !interfaceWitnessPath(path) || !step.scope.includes(path))
    refuse('expected exact declared public non-metadata artifact in the campaign checkout');
  await validateArtifactTargets({type:'artifact',scope:[path],milestones:[milestone]},current,tree,true);
  tracked(tree,path);
  const paths=Object.keys(tree.files), classify=areaClassifier(paths), area=classify(path);
  const roots=new Set(paths.filter(p=>componentManifest.test(basename(p))).map(p=>{tracked(tree,p);return dirname(p);}));
  if(!plain(components) || !roots.has(area.component) || !same(Object.keys(components).sort(),area.affectedComponents) ||
      new Set(Object.values(components)).size!==area.affectedComponents.length)refuse('name exactly one distinct check for each affected component');
  const rows=[];
  for(const component of area.affectedComponents)
    rows.push(await member(current,tree,grant,step,area,classify,component,components[component]));
  return rows;
}

export async function interfaceProposal(current,tree,request){
  const grant=fresh(current,request);
  if(hash(tree)!==current.checkpoint)refuse('preview requires the clean campaign checkpoint');
  const rows=await derive(current,tree,grant,request);
  const components=Object.fromEntries(rows.map(({member:m})=>[m.component,m.name]));
  const revision={...binding(current),milestone:request.milestone,path:request.path,components,
    members:rows.map(({member,projection})=>({...member,projection:{
      entry:projection.entry,index:projection.index,component:projection.component,
      path:projection.path,milestone:projection.milestone}}))};
  const names=new Set(current.interfaceApprovals?.flatMap(p=>p.revision.members.map(m=>m.executionName)));
  reserveNames(names,revision.members);
  const proposal={revision,challenge:hash(revision)};
  prepared.set(proposal,proposal.challenge);
  return proposal;
}

// Under the campaign lock, the operator path first rebuilds the proposal from a
// fresh checkpoint snapshot. The supplied challenge must be the one reviewed.
export function attachInterfaceApproval(current,proposal,challenge){
  const r=proposal.revision;
  fresh(current,r);
  const b=binding(current);
  // A proposal reviewed under a grant that a policy-preserving rebase has since
  // replaced remains attachable; the approval records its own grant and the
  // projection path rebases it.
  const grantKnown=r.grant===b.grant || (current.grantLineage??[]).includes(r.grant) ||
    current.grantRebaseResolved?.previous===r.grant;
  if(prepared.get(proposal)!==challenge || challenge!==proposal.challenge || challenge!==hash(r) ||
      !grantKnown || Object.entries(b).some(([k,v])=>k!=='grant' && r[k]!==v))
    refuse('stale proposal or incorrect approval challenge');
  current.interfaceApprovals=[...current.interfaceApprovals??[],structuredClone(proposal)];
  current.interfaceApprovalHash=challenge;
}

function approvedMember(actual,expected){
  if(actual.index!==expected.index || actual.name!==expected.name || actual.component!==expected.component || actual.executionName!==expected.executionName ||
      actual.fixtures.length!==expected.fixtures.length)return false;
  return actual.fixtures.every(({path,file,mutable},i)=>{
    const pin=expected.fixtures[i];
    if(pin.path!==path || pin.mutable!==mutable)return false;
    // A mutable fixture created by the milestone was approved as absence; its
    // bytes are verified by the actual run. An existing mutable fixture keeps
    // its mode; immutable oracle bytes keep both mode and hash.
    if(mutable){
      if(pin.file===null)return true;
      return file!==null && pin.file[0]===file[0];
    }
    return pin.file?.[0]===file?.[0] && pin.file?.[1]===file?.[1];
  });
}

function rebasedMember(actual,expected){
  // A grant rebase can change catalog positions and executable pins while the
  // reviewed component selector and fixture paths stay the same.
  if(actual.name!==expected.name || actual.component!==expected.component ||
      actual.executionName!==expected.executionName || actual.fixtures.length!==expected.fixtures.length)return false;
  return actual.fixtures.every(({path,file,mutable},i)=>{
    const pin=expected.fixtures[i];
    if(pin.path!==path || pin.mutable!==mutable)return false;
    if(mutable){
      if(pin.file===null)return true;
      return file!==null && pin.file[0]===file[0];
    }
    return pin.file?.[0]===file?.[0] && pin.file?.[1]===file?.[1];
  });
}

async function acceptedWitness(current,r,challenge,rows){
  const result=current.results?.[r.milestone];
  if(!result)refuse('final witness has no accepted milestone');
  const receipt=await read(result.receipt), scope=receipt.receiptScope;
  if(receipt.status!=='PASS' || receipt.stableInputs!==true || receipt.task!==result.task ||
      receipt.source!==result.source || hash(receipt)!==result.receiptHash || scope?.kind!=='CHANGED_SCOPE' ||
      scope.mission!==current.id || scope.task!==result.task)refuse('final witness receipt changed');
  const {directory}=await campaignWorkspace(current.root);
  const checkpoint=await read(join(directory,'checkpoint-'+r.milestone+'.json'));
  if(hash(checkpoint)!==result.source)refuse('final witness checkpoint changed');
  // Only immutable Python fixtures whose original bytes were actually used
  // in the accepted witness may be deferred to final oracle validation.
  return rows.map((row,i)=>{
    const expected=r.members[i], proof=receipt.checks?.find(c=>c.name==='plan: '+row.member.executionName);
    const python=pytestFiles(row.projection.entry);
    if(!python || !expected || proof?.status!=='PASS' || !executedInterfaceWitness(proof,{path:r.path,component:expected.component,challenge}))return row;
    const recheck=new Set();
    const fixtures=row.member.fixtures.map((fixture,j)=>{
      const pin=expected.fixtures[j];
      if(!fixture.mutable && pin?.path===fixture.path && !same(pin.file,fixture.file) &&
          same(checkpoint.files[fixture.path]?.[1],pin.file)){
        recheck.add(fixture.path);return {...fixture,file:pin.file};
      }
      return fixture;
    });
    return {...row,member:{...row.member,fixtures},finalRecheck:recheck};
  });
}

export async function witnessProjections(current,steps,tree,final=false){
  const approvals=records(current), selected=new Map(steps.map(s=>[s.id,s])), projections=[];
  if(!approvals.length)return projections;
  const grant=authority(current), currentChallenge=current.checkCatalog?.challenge;
  for(const {revision:r,challenge} of approvals){
    if(!selected.has(r.milestone))continue;
    if(!same(current.steps[r.milestone],selected.get(r.milestone)))refuse('selected milestone declaration changed');
    let rows=await derive(current,tree,grant,r);
    if(final && rows.length===r.members.length && rows.some((row,i)=>!(r.grant!==currentChallenge?rebasedMember:approvedMember)(row.member,r.members[i])))rows=await acceptedWitness(current,r,challenge,rows);
    const rebased=r.grant!==currentChallenge;
    if(rows.length!==r.members.length ||
        rows.some((row,i)=>!(rebased?rebasedMember:approvedMember)(row.member,r.members[i])))
      refuse('approved fixture, selector or component changed');
    for(const [i,{projection}] of rows.entries())
      projections.push({...projection,challenge,fixturePins:(rebased?rows[i].member.fixtures:r.members[i].fixtures).map(f=>rows[i].finalRecheck?.has(f.path)?{...f,finalRecheck:true}:f)});
  }
  return projections;
}
