import {isAbsolute} from 'node:path';
import {contains,scopeList} from './coverage.mjs';
import {digest} from './evidence.mjs';
import {planCheckProposal} from './plan-check-proposal.mjs';
import {contractsGate} from './prerequisite-contracts.mjs';
import {boundaryGate,boundaryShape} from './boundary-grant.mjs';

const hash=value=>digest(JSON.stringify(value));
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
export const declaration=({depends,...step})=>hash(step);
const name=(child,i)=>`${child} Verify ${i+1}`;
const bounded=scope=>scopeList(scope) && scope.every(path=>path!=='.' && !path.split('/').includes('.git') &&
  !/[\x00-\x1f\x7f*?\[\]{}]/u.test(path));
const within=(inner,outer)=>inner.every(path=>outer.some(scope=>contains(scope,path)));

function context(current) {
  const grant=current.checkCatalog;
  return {campaign:current.id,root:current.root,baseline:current.baseline,source:grant.challenge,
    path:current.path,revision:current.revision,planHash:current.planHash,checkpoint:current.checkpoint,
    previous:grant.prerequisiteHash??null,bindings:grant.bindingHash??null,
    policies:hash(current.artifactPolicy??null),interfaces:hash([current.interfaceApprovalHash,current.interfaceApprovals])};
}

function sameCampaign(c,current) {
  return c && c.campaign===current.id && c.root===current.root && c.baseline===current.baseline &&
    c.source===current.checkCatalog.challenge && c.path===current.path && c.revision<=current.revision &&
    (c.revision!==current.revision || c.planHash===current.planHash);
}

function approvedRows(current) {
  const grant=current.checkCatalog, rows=new Map();
  let previous=null;
  for(const record of grant.prerequisites??[]) {
    const c=record.context;
    if(!sameCampaign(c,current) || c.previous!==previous ||
       !record.rows?.length || record.challenge!==hash({context:c,rows:record.rows}))
      throw new Error('Campaign prerequisite approval fingerprint changed');
    for(const row of record.rows) {
      if(rows.has(row.child))throw new Error('Duplicate campaign prerequisite approval: '+row.child);
      rows.set(row.child,{row,inherited:c.kind==='inherited',node:c.origin?.node,boundary:c.origin?.boundary});
    }
    previous=record.challenge;
  }
  if(previous!==(grant.prerequisiteHash??null))throw new Error('Campaign prerequisite approval history changed');
  return rows;
}

function authorities(current,revision) {
  if(hash(current.steps)!==current.planHash)throw new Error('Registered prerequisite plan fingerprint changed');
  const parents=new Map(), names=new Set(revision.reservedNames), conflicts=new Set();
  for(const parent of Object.values(current.steps))for(const child of parent.depends)
    parents.set(child,parents.has(child) ? null : parent);
  for(const entries of [revision.catalog,current.checkCatalog.bindings,current.artifactPolicy?.revisions.at(-1)?.after.checks])
    for(const entry of entries??[]) {
      if(names.has(entry.name))conflicts.add(entry.name);
      names.add(entry.name);
    }
  return {parents,names,conflicts};
}

// A legacy grant can translate `python -m pytest` through the original policy's
// interpreter. Never infer a replacement from a path, basename or current PATH.
function canonicalGroup(parent,revision) {
  const suites=revision.verifyRunners ? [] : revision.invariantSuites.filter(s=>s.executable && s.cwd==='.' &&
    isAbsolute(s.argvPrefix[0]) && Object.hasOwn(s.scopes,parent.id));
  const checks=(revision.verifyRunners??suites.map(s=>s.argvPrefix)).map(argv=>({argv}));
  const generated=planCheckProposal({[parent.id]:parent},{checks});
  const expected=generated.catalog;
  if(generated.unsupported.length || !expected.length)return;
  if(!expected.every(c=>c.type==='functional') && !(expected.length===2 &&
    expected[0].type==='functional' && same(expected[0].argv.slice(1,3),['-m','pytest']) &&
    (contractsGate(expected[1]) || boundaryGate(expected[1]))))return;
  return {expected,suites};
}

function exactArtifact(entry,check,files){
  const script=entry.argv[1];
  return entry.requirement===check.requirement && same(entry.scope,check.scope) &&
    same(Object.keys(files),[script]) && (files[script]?.[0]&0o170000)===0o100000;
}

function exactCommand(entry,check,pin,suites) {
  if(!check || entry.type!==check.type || entry.invariants || entry.obligations || entry.milestones.length!==1)return false;
  if(!same(entry.argv,check.argv) || (entry.cwd??'.')!==check.cwd || !pin?.executable || !pin.files)return false;
  if(entry.type==='artifact' && !exactArtifact(entry,check,pin.files))return false;
  const runner=suites.find(s=>s.argvPrefix[0]===entry.argv[0]);
  return !runner || same(runner.executable,pin.executable);
}

function fullGroup(parent,step,revision,{names,conflicts}) {
  const group=canonicalGroup(parent,revision);
  if(!group)return;
  const {expected,suites}=group;
  const indices=[];
  for(const [i,entry] of revision.catalog.entries()) {
    if(!entry.milestones?.includes(parent.id))continue;
    const n=indices.length;
    if(!exactCommand(entry,expected[n],revision.pins[i],suites) || conflicts.has(entry.name) ||
       !bounded(entry.scope) || !within(step.scope,entry.scope) || names.has(name(step.id,n)))return;
    indices.push(i);
  }
  if(indices.length===expected.length)return indices;
}

function derive(step,revision,authority) {
  if(!step || Object.hasOwn(revision.declarations,step.id) || !bounded(step.scope))return;
  const parent=authority.parents.get(step.id);
  if(!parent || revision.declarations[parent.id]!==declaration(parent) || step.verify!==parent.verify ||
     !bounded(parent.scope) || !within(step.scope,parent.scope))return;
  const indices=fullGroup(parent,step,revision,authority);
  if(indices?.some(i=>boundaryGate(revision.catalog[i]))){
    if(boundaryShape(step,parent,revision,indices))
      return {child:step.id,parent:parent.id,declaration:hash(step),indices,boundaryParent:hash(parent)};
    return;
  }
  if(indices)return {child:step.id,parent:parent.id,declaration:hash(step),indices};
}

// One further split of an inherited test module, never a general delegation
// chain. Reconstruct the exact fully-hashed parent by removing only this edge.
function nestedRow(step,revision,authority,approved){
  if(!step || Object.hasOwn(revision.declarations,step.id))return;
  const parent=authority.parents.get(step.id), grant=approved.get(parent?.id);
  if(!grant?.inherited || grant.row.root || parent.id===step.id || grant.row.parent===step.id)return;
  const original={...parent,depends:parent.depends.filter(id=>id!==step.id)};
  if(parent.depends.length!==original.depends.length+1 || !same(original.depends,step.depends) ||
    !same(derive(original,revision,authority),grant.row))return;
  if(parent.verify!==step.verify || !['scope','owners','required','checks','advisory','unsupported'].every(k=>same(parent[k],step[k])))return;
  const {indices}=grant.row;
  if(indices.length!==2 || !contractsGate(revision.catalog[indices[1]]) ||
    indices.some((_,i)=>authority.names.has(name(step.id,i))))return;
  return {child:step.id,parent:parent.id,root:grant.row.parent,declaration:hash(step),indices};
}

function nestedChildren(approved){
  const children=new Map();
  for(const grant of approved.values())if(grant.row.root){
    if(!grant.inherited || !grant.node || children.has(grant.row.parent))throw new Error('Invalid nested prerequisite approval chain');
    children.set(grant.row.parent,grant);
  }
  return children;
}

// Not a manual proposal. Only an authenticated technical refusal may issue it.
export function nestedCandidates(current,revision,steps){
  const approved=approvedRows(current), authority=authorities(current,revision);
  const issued=nestedChildren(approved);
  return steps.filter(s=>!approved.has(s.id) && !current.results[s.id] && !issued.has(authority.parents.get(s.id)?.id))
    .map(s=>{const row=derive(s,revision,authority);return row?.boundaryParent ? row : nestedRow(s,revision,authority,approved);}).filter(Boolean);
}

function matchesRow(step,current,revision,authority,approved,children,{row,inherited}){
  if(step!==current.steps[step.id] && !same(step,current.steps[step.id]))return false;
  if(row.root)return inherited && same(row,nestedRow(step,revision,authority,approved));
  const child=children.get(step.id)?.row;
  if(!child)return same(row,derive(step,revision,authority));
  return inherited && child.root===row.parent &&
    same(child,nestedRow(current.steps[child.child],revision,authority,approved));
}

export function proposePrerequisites(current,revision) {
  if(!revision)return {rows:[],challenge:null};
  const approved=approvedRows(current), authority=authorities(current,revision), rows=[];
  if(current.revision>revision.revision)for(const step of Object.values(current.steps)) {
    if(current.results?.[step.id] || approved.has(step.id))continue;
    const row=derive(step,revision,authority);
    if(row && !row.boundaryParent)rows.push(row);
  }
  return {rows,challenge:hash({context:context(current),rows})};
}

export function recordPrerequisites(current,proposal,expected,token) {
  if(!expected.rows.length || expected.challenge!==token || !same(expected,proposal))
    throw new Error('Stale or empty prerequisite approval; review the current proposal');
  const grant=current.checkCatalog;
  const record={context:context(current),...expected};
  grant.prerequisites=[...grant.prerequisites??[],record];
  grant.prerequisiteHash=record.challenge;
}

// Distinct audit origin: do not re-label controller derivation as owner approval.
export function recordInherited(current,row,origin){
  const grant=current.checkCatalog, rows=[row];
  const ctx={...context(current),kind:'inherited',origin};
  const challenge=hash({context:ctx,rows});
  grant.prerequisites=[...grant.prerequisites??[],{context:ctx,rows,challenge}];
  grant.prerequisiteHash=challenge;
}

// The approved row pins the child's exact step bytes, including depends.
export function approvedDeclaration(current,candidate) {
  return approvedRows(current).get(candidate)?.row.declaration;
}

export function approvedPrerequisiteName(current,candidate) {
  return [...approvedRows(current).values()].some(({row})=>row.indices.some((_,i)=>name(row.child,i)===candidate));
}

// The resumed original group gets the same immutable data authority. Validate
// the child edge even when only its parent is being selected.
export function boundaryParents(current,revision){
  const parents=new Map();
  if(!current.checkCatalog?.prerequisites?.some(r=>r.rows.some(row=>row.boundaryParent)))return parents;
  const approved=approvedRows(current), authority=authorities(current,revision);
  for(const {row,inherited,boundary} of approved.values()){
    if(!row.boundaryParent)continue;
    if(!inherited || !boundary || row.indices.some(i=>parents.has(i)) || !same(row,derive(current.steps[row.child],revision,authority)))
      throw new Error('Registered boundary prerequisite no longer matches its original group');
    const profile={...boundary,parent:row.parent,child:row.child};
    for(const index of row.indices)parents.set(index,profile);
  }
  return parents;
}

function prerequisiteGroups(current,revision,steps,missing) {
  const budgetSplit=steps.some(step=>!Object.hasOwn(revision.declarations,step.id) && same(step.scope,['tests/module-shim-baseline.json']));
  if(!budgetSplit && !current.checkCatalog.prerequisiteHash && !current.checkCatalog.prerequisites)return [];
  const approved=approvedRows(current), authority=authorities(current,revision), groups=[];
  const children=nestedChildren(approved);
  for(const step of steps) {
    const approvedChild=approved.get(step.id);
    if(!approvedChild){
      if(budgetSplit && derive(step,revision,authority)?.boundaryParent)
        missing.push({entry:{scope:step.scope},step:step.id,reason:`${step.id}: requires the failed parent's authenticated original boundary group and JSON budget delta`});
      if(!Object.hasOwn(revision.declarations,step.id) &&
         [...approved.values()].some(({row,inherited})=>inherited && current.steps[row.child]?.depends.includes(step.id)))
        missing.push({entry:{scope:step.scope},step:step.id,reason:`${step.id}: nested split requires a unique parent's authenticated refusal and complete original test group on owner continuation`});
      continue;
    }
    const {row,inherited}=approvedChild;
    if(!matchesRow(step,current,revision,authority,approved,children,approvedChild)) {
      missing.push({entry:{scope:step.scope},step:step.id,reason:step.id+': registered prerequisite approval no longer matches'});
      continue;
    }
    groups.push(row.indices.map((index,i)=>({expected:revision.pins[index],entry:{...revision.catalog[index],
      name:name(step.id,i),milestones:[step.id],scope:step.scope,...(inherited&&{inheritedPrerequisite:true}),
      ...(i===0 && children.has(step.id) && {requiredPytestNode:children.get(step.id).node}),
      ...(row.boundaryParent ? {boundary:{...approvedChild.boundary,parent:row.parent,child:row.child}} :
        revision.catalog[index].type==='artifact' && {projectedScript:row.root??row.parent,contractPython:revision.pins[row.indices[0]].executable})}})));
  }
  return groups;
}

export async function selectPrerequisites(current,revision,steps,{checks,missing},validate) {
  for(const group of prerequisiteGroups(current,revision,steps,missing)) {
    const accepted=[];
    for(const {entry,expected} of group) {
      try {accepted.push(await validate(entry,expected));}
      catch(error){missing.push({entry,reason:`${entry.name}: ${error.message}`});}
    }
    if(accepted.length===group.length)checks.push(...accepted);
  }
}
