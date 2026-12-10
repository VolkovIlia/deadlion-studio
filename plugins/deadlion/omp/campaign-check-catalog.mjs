import {lstat,realpath,stat} from 'node:fs/promises';
import {basename,isAbsolute,join,resolve} from 'node:path';
import {executablePath} from './blocker-inputs.mjs';
import {contains,scopeList} from './coverage.mjs';
import {digest,read,snapshot,validatePolicy} from './evidence.mjs';
import {freezeSuites,invariantFile,invariantPin} from './catalog-invariants.mjs';
import {validateArtifactTargets} from './catalog-artifacts.mjs';
import {approvedPrerequisiteName,boundaryParents,declaration,proposePrerequisites,recordPrerequisites,selectPrerequisites} from './catalog-prerequisites.mjs';
import {declaredInputs} from './input-diff.mjs';
import {npmFiles,witnessProjections} from './interface-witness.mjs';
import {verifyToolInputs} from './gate.mjs';

export function changedOriginalProtectedInput(origin,current){
  const commands=new Set((origin.tools?.approvedCommands??[]).map(row=>row.path));
  for(const path of origin.tools?.protected??[]){
    // An approved interpreter is a re-pinnable input, not an oracle: the live
    // task pins its current identity itself.
    if(commands.has(path))continue;
    if(!same(origin.tools.inputs?.[path],current?.inputs?.[path]))return path;
  }
}
import {campaignWorkspace,checkpoint} from './refactor-state.mjs';
import {observeCampaignPolicy} from './campaign-policy.mjs';
import {contractsGate,projectedScriptInputs} from './prerequisite-contracts.mjs';
import {boundaryInputs} from './boundary-projection.mjs';
import {qualifyCodegenGroups} from './pytest-codegen-group.mjs';
import {replacementRecords,reviewReplacement} from './catalog-replacements.mjs';

const hash=value=>digest(JSON.stringify(value));
// The policy identity describes the command shape, not the interpreter path.
const commandIdentity=value=>{
  if(typeof value!=='string'||!value)return value;
  const base=basename(value);
  return /^python(?:\d+(?:\.\d+)*)?$/.test(base)?'python':base;
};
export function identityPolicy(policy){
  if(!policy)return policy;
  const copy=structuredClone(policy);
  for(const check of copy.checks??[])
    if(Array.isArray(check.argv)&&check.argv.length)check.argv[0]=commandIdentity(check.argv[0]);
  if(Array.isArray(copy.tests)&&copy.tests.length)copy.tests=[commandIdentity(copy.tests[0]),...copy.tests.slice(1)];
  return copy;
}
export const policyIdentityHash=policy=>hash(identityPolicy(policy));
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const overlap=(a,b)=>contains(a,b)||contains(b,a);
const fields=new Set(['name','type','argv','cwd','scope','milestones','requirement','invariants','obligations']);
const modes=['Standard','Performance','Research','Evolution'];
const namesStage=(entry,step)=>entry.milestones ? entry.milestones.includes(step.id) : catalogApplies(entry,step);

export function catalogApplies(check,step){
  return (!check.milestones || check.milestones.includes(step.id)) &&
    check.scope.some(path=>step.scope.some(target=>overlap(path,target)));
}

function validateEntry(check,current){
  if(!check || Object.keys(check).some(k=>!fields.has(k)) || !['artifact','functional','invariant'].includes(check.type) ||
     typeof check.name!=='string' || !check.name.trim() || /[\x00-\x1f]/.test(check.name) ||
     !scopeList(check.scope) || !scopeList([check.cwd??'.']) || !Array.isArray(check.argv) ||
     !check.argv.length || check.argv.some(a=>typeof a!=='string' || !a || /[\x00-\x1f]/.test(a)))
    throw new Error('Campaign catalog requires an exact scoped executable specification');
  validateEntryScopes(check,current);
  validateProgram(check);
}

function validateEntryScopes(check,current){
  if(check.milestones!==undefined && (!Array.isArray(check.milestones) || !check.milestones.length ||
      check.milestones.some(id=>!Object.hasOwn(current.steps,id) || !catalogApplies(check,current.steps[id]))))
    throw new Error('Catalog milestone or scope mismatch: '+check.name);
  if(!Object.values(current.steps).some(step=>catalogApplies(check,step)))throw new Error('No matching campaign scope: '+check.name);
}

function validateProgram(check){
  const [program,...args]=check.argv, cmd=basename(program);
  if(args.some(isAbsolute))throw new Error('Use project-relative catalog command arguments: '+check.name);
  if(check.type==='invariant')invariantFile(check);
  if(/^(?:true|echo|printf|:|env|eval|exec)$/.test(cmd))throw new Error('Not an executable check: '+check.name);
  if(/^(?:sh|bash|dash|zsh|fish|ksh)$/.test(cmd) && (check.type!=='artifact' || !scopeList([args[0]]) || args[0].startsWith('-')))
    throw new Error('Catalog shell checks require an exact approved script path');
  if(/^(?:python[\d.]*|node|ruby|perl)$/.test(cmd) && (args.includes('-c') || args.includes('-e') || args.includes('--eval')))
    throw new Error('Catalog interpreter checks require a script or native suite, not inline code');
}

async function inputs(check,root){
  const [argv0,...args]=check.argv, cmd=basename(argv0), cwd=check.cwd??'.';
  const names=[];
  if(check.type==='invariant')names.push(invariantFile(check));
  if(/^(?:sh|bash|dash|zsh|fish|ksh|python[\d.]*|node|ruby|perl)$/.test(cmd) && args[0] && !args[0].startsWith('-'))
    names.push(join(cwd,args[0]));
  if(cmd==='npm'){
    const prefix=args.indexOf('--prefix');
    names.push(join(cwd,prefix<0?'.':args[prefix+1],'package.json'));
  }
  if(cmd==='make'){
    const option=args.indexOf('-C');
    names.push(await makefile(root,join(cwd,option<0?'.':args[option+1])));
  }
  return names;
}

async function makefile(root,directory){
  for(const name of ['GNUmakefile','makefile','Makefile']){
    const path=join(directory,name);
    try {await lstat(join(root,path));return path;}
    catch(error){if(error.code!=='ENOENT')throw error;}
  }
  throw new Error('approved makefile unavailable: '+directory);
}

// The checkout snapshot supplies file bytes. Resolve executables without ever running them.
// Share directory/executable observations across selectors from the same suite.
async function pin(check,root,tree,cache){
  const cwd=resolve(root,check.cwd??'.'), argv0=check.argv[0], key=JSON.stringify([cwd,argv0]);
  if(!cache.has(key))cache.set(key,(async()=>{
    if(await realpath(cwd)!==cwd || !(await stat(cwd)).isDirectory())throw new Error('directory changed');
    const path=executablePath(argv0,cwd);
    if(!path)throw new Error('executable unavailable');
    const info=await stat(path,{bigint:true});
    return {path,real:await realpath(path),identity:[info.dev,info.ino,info.size,info.ctimeNs].map(String)};
  })());
  const executable=await cache.get(key);
  const files={};
  for(const path of await inputs(check,root)){
    if(!scopeList([path]) || !Number.isInteger(tree.files[path]?.[1]?.[0]) || await realpath(join(root,path))!==join(root,path))
      throw new Error('approved script or manifest unavailable: '+path);
    files[path]=tree.files[path][1];
  }
  return {executable,files};
}

const binding=current=>({campaign:current.id,root:current.root,baseline:current.baseline,checkpoint:current.checkpoint,
  planHash:current.planHash,revision:current.revision,history:hash(current.artifactPolicy??null)});

function verifyRunners(policy){
  const names=new Set([policy.tests,...(policy.checks??[]).map(c=>c.argv)]
    .filter(argv=>argv?.[1]==='-m' && argv[2]==='pytest').map(argv=>argv[0]));
  return [...names].map(name=>[name,'-m','pytest']);
}

export async function prepareCatalogGrant(task,current,catalog,{signal,invariantSuites=[],refusals}={}){
  if(current.checkCatalog)throw new Error('Campaign already has a check catalog grant');
  if(!Array.isArray(catalog))throw new Error('Campaign catalog must be an array');
  if(task.root!==current.root || (task.refactor ? task.refactor.campaign!==current.id || task.baselineHash!==current.checkpoint :
    task.baselineHash!==current.baseline))throw new Error('Campaign catalog approval task or checkpoint changed');
  const observedPolicy=await observeCampaignPolicy(task,current,await verifyToolInputs(task,{signal}));
  // The live task may still carry the checks bound under an older grant. A base
  // policy never owns them; normalize before comparing or hashing.
  const policy=baseCampaignPolicy(task,observedPolicy.policy);
  const observed=observedPolicy.observed;
  const {baseline,verified}=await originalAuthority(task,current,policy,observed);
  const tree=await snapshot(task.root,{signal}), cache=new Map(), pins=[], unavailable=[];
  for(const entry of catalog){
    validateEntry(entry,current);
    await validateArtifactTargets(entry,current,tree);
    try {
      const pinned=await pin(entry,task.root,tree,cache);
      // A milestone that declares the oracle bytes in its own Files: scope may
      // own the candidate version; every other pinned input stays exact.
      const owned=(entry.milestones??[]).flatMap(id=>current.steps[id]?.scope??[]);
      for(const [path,identity] of Object.entries(pinned.files))
        if(!same(verified.files[path]?.[1],identity) && !declaredInputs(owned,current.root,[path]))
          throw new Error('input differs from the verified checkpoint: '+path);
      pins.push(pinned);
    } catch(error){
      pins.push(null);
      unavailable.push({name:entry.name,reason:error.message});
    }
  }
  validatePolicy({...policy,checks:[...policy.checks??[],...catalog]},modes,tree.files);
  const suites=await freezeSuites(current,invariantSuites,baseline,async suite=>{
    try {return (await pin({type:'functional',cwd:suite.cwd,argv:suite.argvPrefix},task.root,tree,cache)).executable;}
    catch(error){
      unavailable.push({name:'Named invariants: '+suite.argvPrefix[0],reason:error.message});
      return null;
    }
  });
  const declarations=Object.fromEntries(Object.values(current.steps).map(step=>[step.id,declaration(step)]));
  const baseMilestones=Object.values(current.steps)
    .filter(step=>(policy.checks??[]).some(check=>catalogApplies(check,step))).map(step=>step.id);
  const revision={...binding(current),source:hash(tree),policyHash:policyIdentityHash(policy),verifier:hash(observed),
    reservedNames:(policy.checks??[]).map(c=>c.name),declarations,baseMilestones,catalog,pins,invariantSuites:suites,unavailable,
    ...(refusals && {refusals}),
    verifyRunners:verifyRunners(policy)};
  return {revision,challenge:hash(revision)};
}

async function originalAuthority(task,current,policy,observed){
  const {directory}=await campaignWorkspace(task.root);
  const global=await read(join(directory,'global.json'));
  const origin=await read(join(global.baselineTask,'task.json'));
  const baseline=global.baseline;
  if(origin.root!==current.root || origin.baselineHash!==current.baseline || hash(baseline)!==current.baseline ||
      global.source!==current.baseline || !task.refactor && task.directory!==origin.directory)
    throw new Error('Original campaign baseline changed');
  const approved=current.artifactPolicy?.revisions.at(-1)?.after??baseCampaignPolicy(origin);
  if(!same(identityPolicy(policy),identityPolicy(approved)) || task.policyHash!==origin.policyHash)throw new Error('Catalog approval requires the pinned campaign policy');
  const changedProtected=changedOriginalProtectedInput(origin,observed);
  if(changedProtected)throw new Error('Original protected verification input changed: '+changedProtected);
  return {baseline,verified:await checkpoint(directory,current)};
}

export function attachCatalogGrant(current,grant,{lineage=false}={}){
  if(current.checkCatalog || grant.challenge!==hash(grant.revision) ||
    Object.entries(binding(current)).some(([k,v])=>grant.revision[k]!==v))throw new Error('Stale campaign catalog grant');
  current.checkCatalog=grant;
  // A policy-preserving rebase inherits its history; a new delegation is a new
  // authority and cannot validate approvals issued under the old one.
  if(!lineage) delete current.grantLineage;
}

// A plan revision may re-declare an unverified milestone. The old grant then
// describes a step that no longer exists and can never select that milestone.
// Retiring it lets the same approved policy rebuild a grant from the revised
// plan; accepted milestones keep their receipts.
export function staleGrant(current, identityHash){
  const grant=current.checkCatalog, revision=grant?.revision;
  if(!revision)return;
  if(identityHash && revision.policyHash!==identityHash)return grant;
  // A grant is valid only when every unverified milestone it declared has a
  // catalog check and still has the declared command. A missing check is a
  // grant with nothing to run, not a delegated campaign.
  for(const [id,decl] of Object.entries(revision.declarations??{})){
    const step=current.steps?.[id];
    if(current.results?.[id] || !step)continue;
    // A step whose Verify is not a pytest command cannot have a delegated
    // pytest check; its grant coverage is the base policy's concern. The
    // damaged-grant case is a pytest milestone declared without its check.
    if(!/\b(?:python(?:3(?:\.\d+)?)?\s+-m\s+pytest|pytest)\b/.test(step.verify ?? ''))continue;
    if(!(revision.catalog??[]).some(entry=>(entry.milestones??[]).includes(id)) &&
       !(revision.baseMilestones??[]).includes(id))return grant;
    if(decl!==declaration(step))return grant;
  }
}

// Grants issued before the lineage existed are recoverable from the approvals
// themselves: each approval names the grant it was reviewed under. Adopt only
// those recorded against the same campaign, root, baseline and artifact policy,
// so a different delegation is never inherited.
export function backfillGrantLineage(current){
  const rows=current.interfaceApprovals??[];
  if(!rows.length)return false;
  const policies=hash(current.artifactPolicy??null);
  const lineage=new Set(current.grantLineage??[]);
  if(current.grantRebaseResolved?.previous)lineage.add(current.grantRebaseResolved.previous);
  let changed=false;
  for(const row of rows){
    const r=row?.revision;
    if(!r || r.campaign!==current.id || r.root!==current.root || r.baseline!==current.baseline ||
        r.policies!==undefined && r.policies!==policies || typeof r.grant!=='string')continue;
    if(!lineage.has(r.grant)){lineage.add(r.grant);changed=true;}
  }
  if(changed)current.grantLineage=[...lineage].slice(-32);
  return changed;
}

export function retireStaleGrant(current, identityHash){
  const stale=staleGrant(current, identityHash);
  if(!stale)return false;
  // Bindings on milestones whose declaration did not move stay valid; the
  // rebuilt grant reattaches them, so a revision cannot silently drop them.
  const bindings=(stale.bindings??[]).filter(binding=>(binding.milestones??[]).every(id=>
    !current.results?.[id] && stale.revision.declarations?.[id]===declaration(current.steps[id])));
  current.grantRebase={previous:stale.challenge,revision:current.revision,bindings};
  current.grantLineage=[...new Set([...(current.grantLineage??[]),stale.challenge])].slice(-32);
  delete current.checkCatalog;
  return true;
}

export function catalogRevision(current){
  const grant=current.checkCatalog;
  if(!grant)return;
  const {revision,challenge}=grant;
  if(challenge!==hash(revision) || revision.campaign!==current.id || revision.baseline!==current.baseline || revision.root!==current.root)
    throw new Error('Campaign check grant fingerprint changed');
  if(grant.bindings && grant.bindingHash!==hash(grant.bindings))throw new Error('Campaign invariant bindings changed');
  if(grant.finalBindings && grant.finalBindingHash!==hash(grant.finalBindings))throw new Error('Final invariant bindings changed');
  return revision;
}

export function prerequisiteProposal(current) {
  return proposePrerequisites(current,catalogRevision(current));
}

export function attachPrerequisiteApproval(current,proposal,digest) {
  recordPrerequisites(current,proposal,prerequisiteProposal(current),digest);
}

async function finalInvariantPin(current,revision,entry,tree) {
  const expected=invariantPin(revision,entry);
  const path=invariantFile(entry), identity=tree.files[path]?.[1];
  if(same(expected.files[path],identity))return expected;
  // An accepted stage already authorized and executed this exact node. A
  // final binding may narrow that check, using exactly its proven test bytes.
  const [id]=entry.milestones, accepted=current.results[id];
  const {directory}=await campaignWorkspace(current.root);
  const receipt=await read(accepted.receipt);
  const frozen=await read(join(directory,'checkpoint-'+id+'.json'));
  const node=entry.invariants[0];
  if(hash(receipt)!==accepted.receiptHash || receipt.status!=='PASS' || receipt.stableInputs!==true ||
      receipt.task!==accepted.task || receipt.source!==accepted.source ||
      receipt.receiptScope?.mission!==current.id || hash(frozen)!==accepted.source ||
      !identity || !same(frozen.files[path]?.[1],identity) ||
      !receipt.checks?.some(check=>{
        const coverage=check.coverage, execution=coverage?.execution;
        return check.status==='PASS' && check.executed && !check.reusedEvidence &&
          coverage?.type==='functional' && same(coverage.argv?.slice(0,3),entry.argv.slice(0,3)) &&
          entry.scope.every(target=>coverage.paths?.some(scope=>contains(scope,target))) &&
          execution?.source==='pytest phase report' && execution.incomplete===false &&
          execution.passedNames?.filter(name=>name===node).length===1;
      }))throw new Error('Final invariant oracle differs from its accepted, executed test bytes');
  return {...expected,files:{[path]:identity}};
}

// The caller holds the campaign lock and verifies the session and the named risk.
// A binding selects a frozen baseline oracle; it cannot introduce a command.
export async function bindCatalogInvariant(current,entry,tree,{final=false}={}){
  const revision=catalogRevision(current);
  if(!revision || !revision.invariantSuites.length)throw new Error('No delegated invariant suites for this campaign');
  validateEntry(entry,current);
  validatePolicy({checks:[entry]},modes,tree.files);
  const step=current.steps[entry.milestones?.[0]];
  if(!step || revision.declarations[step.id]!==declaration(step) ||
      (final ? !current.results?.[step.id] || hash(tree)!==current.checkpoint : current.results?.[step.id]))
    throw new Error(final ? 'Final invariant requires an accepted milestone and its current campaign checkpoint' :
      'Invariant grant requires the original, unfinished milestone');
  const expected=final ? await finalInvariantPin(current,revision,entry,tree) : invariantPin(revision,entry);
  if(!same(await pin(entry,current.root,tree,new Map()),expected))throw new Error('Delegated invariant oracle or runner changed');
  const field=final ? 'finalBindings' : 'bindings';
  const bindings=current.checkCatalog[field]??[];
  if(bindings.some(row=>same(row,entry)))return;
  const existing=[...current.checkCatalog.bindings??[],...current.checkCatalog.finalBindings??[]];
  if(revision.reservedNames.includes(entry.name) || revision.catalog.some(row=>row.name===entry.name) ||
      current.artifactPolicy?.revisions.at(-1)?.after.checks.some(row=>row.name===entry.name) ||
      existing.some(row=>row.name===entry.name) || approvedPrerequisiteName(current,entry.name))
    throw new Error('Conflicting campaign check name: '+entry.name);
  current.checkCatalog[field]=[...bindings,entry];
  current.checkCatalog[final ? 'finalBindingHash' : 'bindingHash']=hash(current.checkCatalog[field]);
}

async function selectedCheck(current,entry,expected,tree,cache,requireArtifacts) {
  await validateArtifactTargets(entry,current,tree,requireArtifacts);
  const observed=await pin(entry,current.root,tree,cache);
  if(!same(observed,expected)) {
    // A milestone that declares the oracle bytes in its own Files: scope may
    // move them; the check still executes the candidate bytes with fresh
    // evidence. Any other pinned change keeps the grant strict.
    const changed=Object.keys({...expected.files,...observed.files})
      .filter(path=>!same(expected.files?.[path],observed.files?.[path]));
    const scope=(entry.milestones??[]).flatMap(id=>current.steps[id]?.scope??[]);
    if(!same(expected.executable,observed.executable) || !declaredInputs(scope,current.root,changed))
      throw new Error('approved input changed');
  }
  if(entry.inheritedPrerequisite && entry.argv[0]==='npm'){
    const base=join(entry.cwd??'.',entry.argv[1]==='--prefix'?entry.argv[2]:'.');
    const targets=await npmFiles(entry,expected,tree,base);
    await validateArtifactTargets({...entry,type:'artifact',scope:targets},current,tree,requireArtifacts);
  }
  const {contractPython,...spec}=entry;
  if(entry.boundary && entry.type==='artifact')
    return {...spec,campaignCatalog:true,...await boundaryInputs(current,entry,tree,requireArtifacts,expected.executable)};
  const inputs=entry.projectedScript ? await projectedScriptInputs(current,entry,tree,requireArtifacts,expected.executable) :
    {catalogInputs:Object.keys(expected.files)};
  return {...spec,campaignCatalog:true,...inputs,
    ...(contractsGate(entry) && !entry.projectedScript && {contractsCapsule:{shell:observed.executable}}),
    ...(entry.type==='functional' && {requireTestCount:'catalog'})};
}

async function scopedWitnesses(current,steps,tree,missing,final){
  try {return await witnessProjections(current,steps,tree,final);}
  catch(error){
    if(!steps.length)throw error;
    if(steps.length===1){
      const [step]=steps;
      missing.push({entry:{scope:step.scope},step:step.id,reason:error.message});
      return [];
    }
    // A stale consumer test must not strand independent prerequisite work.
    const rows=[];
    for(const step of steps)rows.push(...await scopedWitnesses(current,[step],tree,missing,final));
    return rows;
  }
}

async function selectWitnesses(current,steps,tree,checks,missing,select,final) {
  if(!current.interfaceApprovalHash && !current.interfaceApprovals)return;
  const projections=await scopedWitnesses(current,steps,tree,missing,final);
  for(const {index,entry,path,component,challenge,milestone,fixturePins} of projections){
    try {
      const selected=await select(entry,current.checkCatalog.revision.pins[index]);
      const existing=checks.findIndex(c=>c.name===entry.name);
      if(existing!==-1 && (!same(checks[existing],selected) || current.checkCatalog.revision.catalog[index].name!==entry.name))
        throw new Error('Conflicting interface check name: '+entry.name);
      selected.witnessTestPins=Object.fromEntries(fixturePins.filter(f=>f.mutable || final && f.finalRecheck).map(f=>[f.path,f.file]));
      selected.interfaceWitness={path,component,challenge};
      if(existing===-1)checks.push(selected);
      else checks[existing]=selected;
    } catch(error){missing.push({entry,step:milestone,reason:`${entry.name}: ${error.message}`});}
  }
}

export async function previewScopedReplacement(current,task,request,tree){
  catalogRevision(current);
  return reviewReplacement(current,task,request,tree,entry=>{
    validateEntry(entry,current);
    validatePolicy({checks:[entry]},modes,tree.files);
    return pin(entry,current.root,tree,new Map());
  });
}

async function refusedChecks(current,steps,{checks,missing},select){
  const refusals=current.checkCatalog.revision.refusals;
  if(!refusals)return;
  const reviewed=replacementRecords(current);
  for(const step of steps){
    if(!refusals[step.id])continue;
    const replacement=reviewed.get(step.id);
    if(replacement && replacement.context.declaration===declaration(step) && same(step.scope,replacement.entry.scope) &&
      step.verify===replacement.context.originalVerify){
      try {checks.push(await select(replacement.entry,replacement.pin));continue;}
      catch(error){missing.push({entry:replacement.entry,step:step.id,reason:error.message});}
    }
    for(const reason of refusals[step.id])missing.push({entry:{scope:step.scope},step:step.id,reason});
  }
}

export async function catalogForSteps(current,steps,tree,requireArtifacts=false,final=false){
  const revision=catalogRevision(current);
  const checks=[],missing=[],cache=new Map();
  const entries=revision ? [...revision.catalog,...current.checkCatalog.bindings??[]] : [];
  const boundary=boundaryParents(current,revision);
  for(const [i,entry] of entries.entries()){
    const targets=steps.filter(step=>namesStage(entry,step));
    if(!targets.length)continue;
    for(const step of targets){
      if(entry.milestones && revision.declarations[step.id]!==declaration(step))
        missing.push({entry,step:step.id,reason:`${entry.name}: registered milestone declaration changed`});
    }
    try {
      let expected=i<revision.catalog.length ? revision.pins[i] : invariantPin(revision,entry);
      if(!expected && i<revision.catalog.length){
        // A pin recorded null belongs to the state at grant creation. The
        // checkpoint has moved since; re-pin the same approved entry only when
        // its files now match the checkpoint, without changing the grant.
        try{
          const repinned=await pin(entry,current.root,tree,cache);
          const {directory}=await campaignWorkspace(current.root);
          const checkpointFiles=(await checkpoint(directory,current)).files;
          for(const [path,identity] of Object.entries(repinned.files)){
            const old=checkpointFiles[path]?.[1];
            if(old ? JSON.stringify(old)!==JSON.stringify(identity) : !entry.scope.includes(path))
              throw new Error('approved input differs from the checkpoint: '+path);
          }
          expected=repinned;
        }catch(error){ missing.push({entry,reason:`${entry.name}: ${error.message}`}); continue; }
      }
      if(!expected)throw new Error(revision.unavailable.find(row=>row.name===entry.name)?.reason??'approved input unavailable');
      const profile=i<revision.catalog.length && boundary.get(i);
      checks.push(await selectedCheck(current,profile ? {...entry,boundary:profile} : entry,expected,tree,cache,requireArtifacts));
    } catch(error){missing.push({entry,reason:`${entry.name}: ${error.message}`});}
  }
  if(revision){
    const select=(entry,pin)=>selectedCheck(current,entry,pin,tree,cache,requireArtifacts);
    await refusedChecks(current,steps,{checks,missing},select);
    await selectPrerequisites(current,revision,steps,{checks,missing},select);
    await selectWitnesses(current,steps,tree,checks,missing,select,final);
    const finalSteps=steps.length===Object.keys(current.steps).length &&
      steps.every(step=>Object.hasOwn(current.results,step.id)) ? current.steps : undefined;
    missing.push(...await qualifyCodegenGroups(checks,revision,finalSteps));
    if(final) for(const entry of current.checkCatalog.finalBindings??[]){
      if(!steps.some(step=>namesStage(entry,step)))continue;
      try {
        const expected=await finalInvariantPin(current,revision,entry,tree);
        if(!same(await pin(entry,current.root,tree,cache),expected))
          throw new Error('Delegated final invariant oracle or runner changed');
        checks.push(await select(entry,expected));
      } catch(error){missing.push({entry,reason:`${entry.name}: ${error.message}`});}
    }
  }
  return {checks,missing};
}

export async function delegatedInvariantStages(current,steps,tree) {
  const grant=catalogRevision(current), eligible=new Set(), cache=new Map();
  for(const suite of grant?.invariantSuites??[]){
    if(!Object.entries(suite.files).some(([p,bytes])=>same(tree.files[p]?.[1],bytes)))continue;
    const runner={argv:suite.argvPrefix,cwd:suite.cwd,type:'functional'};
    try { if(!same((await pin(runner,current.root,tree,cache)).executable,suite.executable))continue; }
    catch { continue; } // A missing runner cannot bind an executable invariant.
    for(const step of steps)if(Object.hasOwn(suite.scopes,step.id) && declaration(step)===grant.declarations[step.id])eligible.add(step.id);
  }
  return eligible;
}

export function baseCampaignPolicy(task,policy=task.policy){
  // A policy never owns a grant in its base form. A stale pair or a catalog
  // check left after a rebase or delegation must not change the policy digest.
  const {campaignGrant,campaignBindings,...rest}=policy;
  const catalog=(rest.checks??[]).some(c=>c.campaignCatalog);
  if(!task.catalogRevision && !catalog)return rest;
  const base=(rest.checks??[]).filter(c=>!c.campaignCatalog);
  if(base.length||task.catalogHadChecks)return {...rest,checks:base};
  delete rest.checks;
  return rest;
}
