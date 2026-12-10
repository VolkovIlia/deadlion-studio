import { basename, join } from 'node:path';
import { changes, digest, persist, read, snapshot, stateHome } from './evidence.mjs';
import { activeOperation } from './operations.mjs';
import { attachCatalogGrant, backfillGrantLineage, baseCampaignPolicy, bindCatalogInvariant, catalogRevision, policyIdentityHash, prepareCatalogGrant, retireStaleGrant } from './campaign-check-catalog.mjs';
import { pytestNodeFile } from './catalog-invariants.mjs';
import { saveDurable } from './candidate-bundle.mjs';
import { planCheckProposal } from './plan-check-proposal.mjs';
import { planSource } from './refactor-plan.mjs';
import { campaignWorkspace, loadReservedTask, matchesReservation, optional, ownerAlive, readyMilestones, reservation, state, withCampaignLock } from './refactor-state.mjs';
import { contains, scopeList, OBLIGATIONS } from './coverage.mjs';
import { invariantRisk } from './gate.mjs';
import { exhausted } from './execution.mjs';
import {reviewDelegation} from './campaign-review.mjs';

import { invariantSuites, launchProposal } from './campaign-bootstrap.mjs';
// Called under the lock before the new campaign is made visible. The
// global baseline is already saved, but no milestone has been reserved.
export async function installStandingGrant(task, current, baseline, proposal, signal) {
  const grant = await prepareCatalogGrant(task,current,proposal.catalog,
    {signal,refusals:proposal.refusals,invariantSuites:proposal.suites??invariantSuites(current,task.policy,baseline)});
  if (grant.revision.source !== current.checkpoint) throw new Error('Checkout changed while binding the campaign grant');
  attachCatalogGrant(current,grant);
}

// A task bound to a withdrawn grant cannot carry its selection into the new
// one. Clear the stale binding before any projectGrant comparison.
export async function unbindWithdrawnGrant(task,current){
  if(!task?.catalogRevision)return false;
  if(current.checkCatalog && task.catalogRevision===current.checkCatalog.challenge)return false;
  delete task.catalogRevision;
  delete task.catalogSelection;
  if(task.policy){
    delete task.policy.campaignGrant;
    delete task.policy.campaignBindings;
    task.policy={...task.policy,checks:(task.policy.checks??[]).filter(check=>check.campaignCatalog!==true)};
  }
  await persist(task);
  return true;
}

function migrationOwner(ctx,current){
  const session=ctx.sessionManager?.getSessionId();
  return session && ctx.agent?.kind==='main' && current.selection?.kind==='campaign' &&
    current.selection.session===session && !exhausted(current.execution??{}) && current.planningStop?.checkpoint!==current.checkpoint;
}

function originalPlan(current,original){
  return original.reason==='Initial technical plan' && original.path===current.path && original.text===current.text &&
    digest(JSON.stringify(original.steps))===current.planHash && digest(JSON.stringify(current.steps))===current.planHash;
}

// Called by the locked owner handoff only, never by status or manual selection.
export async function installBootstrapAtCheckpoint(ctx,current,directory,tree,signal){
  if(current.checkCatalog || current.bootstrapVersion || current.revision!==1 || current.artifactPolicy ||
    !migrationOwner(ctx,current) || !readyMilestones(current).length || digest(JSON.stringify(tree))!==current.checkpoint)return;
  const task=await grantTask(ctx,current,directory);
  if(activeOperation(task) || task.lastOperation && !task.lastOperation.collected)return;
  const original=await read(join(directory,'plans','1.json'));
  if(!originalPlan(current,original))return;
  const {baseline}=await read(join(directory,'global.json'));
  const proposal=launchProposal(task,original,baseline);
  if(!proposal || proposal.unsupported.length)return;
  await installStandingGrant(task,current,baseline,proposal,signal);
  await saveDurable(state(directory),current);
}


async function grantTask(ctx, current, directory, active) {
  const session = ctx.sessionManager?.getSessionId();
  if (!session || current.selection?.session !== session || active && active.session !== session)
    throw new Error('Open the owning OMP session to delegate campaign checks');
  if (active) {
    if (await ownerAlive(active.owner) && active.owner.pid !== process.pid)
      throw new Error('Another OMP process owns the reserved milestone');
    const task = await loadReservedTask(ctx, join(stateHome(), active.task), active.task);
    if (!matchesReservation(current, active, task) || current.results[active.id] || current.retired?.[task.id])
      throw new Error('The milestone reservation no longer matches the campaign');
    return task;
  }
  const global = await read(join(directory, 'global.json'));
  const id = basename(global.baselineTask);
  if (join(stateHome(), id) !== global.baselineTask) throw new Error('Invalid original campaign task path');
  const task = await read(join(global.baselineTask, 'task.json'));
  if (task.id !== id || task.directory !== global.baselineTask || task.root !== current.root ||
      task.cwd !== ctx.cwd || task.baselineHash !== current.baseline || global.source !== current.baseline)
    throw new Error('Original campaign baseline changed');
  return task;
}

// Only an explicit operator slash command supplies approval or direct delegation.
export async function automateCampaign(ctx, {approval, delegate = false, request} = {}, signal) {
  if (ctx.agent?.kind === 'sub') throw new Error('Only the owning main session can inspect or delegate this campaign');
  const {directory,root} = await campaignWorkspace(ctx.cwd);
  return withCampaignLock(directory, async () => {
    const current = await read(state(directory));
    if (current.root !== root || current.status !== 'ACTIVE' || current.pendingRestore)
      throw new Error('Campaign must be active in this checkout with no restoration in progress');
    const active = await optional(reservation(directory));
    if (exhausted(current.execution ?? {})) throw new Error('Campaign budget exhausted');
    const task = await grantTask(ctx, current, directory, active);
    if (activeOperation(task) || ['COMPLETE','PENDING'].includes(task.lastOperation?.status) && !task.lastOperation.collected)
      throw new Error('Collect the verification operation before delegating checks');
    await unbindWithdrawnGrant(task,current);
    // A ready milestone whose declaration moved past the grant cannot be
    // selected by it. Retire the stale revision so the pinned policy rebuilds.
    if (backfillGrantLineage(current)) await saveDurable(state(directory), current);
    const identityHash = policyIdentityHash(baseCampaignPolicy(task));
    if (current.checkCatalog) {
      if (retireStaleGrant(current, identityHash)) {
        await saveDurable(state(directory), current);
        await unbindWithdrawnGrant(task,current);
      }
      else {
        if (delegate && current.revision===current.checkCatalog.revision.revision)
          return {campaign:current.id,revision:current.revision,status:'ALREADY DELEGATED',
            next:'The original catalog is installed. Use deadlion_verify action=plan_checks to inspect current verification gaps.'};
        if (active && !approval && !request)
          return {campaign:current.id,revision:current.revision,status:'NOT VERIFIED',milestone:active.id,
            next:'Finish or defer the reserved milestone before reviewing additional checks.'};
        if (active) throw new Error('Cannot amend checks during a milestone reservation');
        return reviewDelegation(current,directory,task,{approval,request},signal);
      }
    }
    const rebase = Boolean(current.grantRebase);
    if (request) throw new Error('Review component checks only after delegating the original campaign checks');
    if (!active && digest(JSON.stringify(await snapshot(root,{signal}))) !== current.checkpoint)
      throw new Error('Working checkout differs from the registered checkpoint; no grant issued');
    const plan = await planSource(root, current.path);
    if (plan.planHash !== current.planHash || digest(JSON.stringify(current.steps)) !== current.planHash)
      throw new Error('Working Verify declarations differ from the registered plan; no grant issued');
    const policy = current.artifactPolicy?.revisions.at(-1)?.after ?? task.policy;
    const {catalog,unsupported} = planCheckProposal(current.steps, policy);
    if (unsupported.length) return {campaign:current.id, status:'NOT VERIFIED', unsupported, reason:'No partial plan grant was issued.'};
    const global = await read(join(directory, 'global.json'));
    if (digest(JSON.stringify(global.baseline)) !== current.baseline) throw new Error('Original baseline changed');
    const suites = invariantSuites(current, policy, global.baseline);
    const grant = await prepareCatalogGrant(task, current, catalog, {signal, invariantSuites:suites});
    if (!rebase && !approval && !delegate) return {campaign:current.id, revision:current.revision, status:'PROPOSAL', checks:catalog,
      unavailable:grant.revision.unavailable,
      invariantSuites:suites.map(({testFiles,...s}) => ({...s,baselineTests:testFiles.length})),
      next:'/deadlion refactor automate '+grant.challenge};
    if (!rebase && !delegate && approval !== grant.challenge) throw new Error('Stale campaign delegation; no changes written. Review /deadlion refactor automate');
    attachCatalogGrant(current, grant, {lineage: rebase});
    if (rebase) {
      const bindings = current.grantRebase.bindings ?? [];
      if (bindings.length) {
        current.checkCatalog.bindings = bindings;
        current.checkCatalog.bindingHash = digest(JSON.stringify(bindings));
      }
      current.grantRebaseResolved = { previous: current.grantRebase.previous, challenge: grant.challenge, revision: current.revision };
      delete current.grantRebase;
    }
    const session = ctx.sessionManager?.getSessionId?.();
    current.selection = {...(current.selection ?? {}), kind:'run', ...(session && {session})};
    await saveDurable(state(directory), current);
    return {campaign:current.id, directory, revision:current.revision, status:'DELEGATED', unavailable:grant.revision.unavailable, next:'Continue.'};
  });
}

// Agents supply a node identity, never a command, executable, cwd or new scope.
export async function bindInvariant(ctx, reference, args, signal) {
  const {directory,root} = await campaignWorkspace(ctx.cwd);
  if (!reference?.campaign || reference.directory !== directory || ctx.agent?.kind === 'sub')
    throw new Error('Select the owning campaign before binding a test');
  return withCampaignLock(directory, async () => {
    const current = await read(state(directory)), id = args.milestone;
    const final = reference.finalCheckpoint !== undefined;
    if (current.id !== reference.campaign || current.root !== root || current.status !== 'ACTIVE' || current.pendingRestore ||
        !ctx.sessionManager?.getSessionId() || current.selection?.session !== ctx.sessionManager.getSessionId() ||
        !['run','campaign'].includes(current.selection.kind)) throw new Error('No autonomous test delegation for this session');
    if (exhausted(current.execution ?? {}) || current.planningStop?.checkpoint === current.checkpoint)
      throw new Error('Campaign planning budget unavailable or exhausted');
    const active = await optional(reservation(directory));
    if (final) {
      if (active || reference.finalCheckpoint!==current.checkpoint || reference.finalRevision!==current.revision ||
          !Object.keys(current.steps).every(stage=>Object.hasOwn(current.results,stage)))
        throw new Error('Select the current completed milestone checkpoint before binding final evidence');
    } else if (active) {
      if (active.id !== id) throw new Error('Cannot bind evidence on behalf of another reservation');
      const task = await grantTask(ctx,current,directory,active);
      if (exhausted(task) || activeOperation(task) || task.lastOperation && !task.lastOperation.collected)
        throw new Error('Finish the pending verification operation within budget before binding an invariant');
    } else if (!readyMilestones(current).some(step => step.id === id)) {
      throw new Error('Select a ready, unfinished milestone to bind an invariant');
    }
    const step = Object.hasOwn(current.steps, id) && current.steps[id];
    if (!step || Boolean(current.results[id]) !== final || !step.depends.every(dep => current.results[dep]) ||
        !scopeList([args.path]) || !step.scope.some(scope => contains(scope,args.path)) || !OBLIGATIONS.includes(args.obligation))
      throw new Error('Select a required obligation on an eligible milestone path');
    const file = pytestNodeFile(args.node);
    if (!args.reason?.trim() || args.reason.length > 1000 || !file)
      throw new Error('Supply an exact pytest test node and the behavior it establishes');
    const tree = await snapshot(root,{signal});
    const suite = catalogRevision(current)?.invariantSuites?.find(s => Object.hasOwn(s.scopes,id) && Object.hasOwn(s.files,file));
    if (!suite || !Object.hasOwn(tree.files, args.path)) throw new Error('No matching delegated test suite or target path');
    if (!active && digest(JSON.stringify(tree)) !== current.checkpoint) throw new Error('Checkout changed before invariant binding');
    // The final gate detects cross-file obligations on the complete campaign diff.
    // The binding still belongs to the exact path and scope of its accepted stage.
    const paths = final ? await finalInvariantPaths(directory,current,tree) :
      Object.keys(tree.files).filter(p => step.scope.some(scope => contains(scope,p)));
    const risk = await invariantRisk({root},paths,{signal},{declarationsOnly:!final});
    if (!risk.some(row => row.path === args.path && row.obligations.includes(args.obligation)))
      throw new Error('No such invariant obligation for this scoped path');
    const entry = {name:`${id} ${args.obligation} ${args.path}`, type:'invariant', milestones:[id], cwd:suite.cwd,
      scope:[args.path], argv:[...suite.argvPrefix,args.node], requirement:args.reason.trim(),
      invariants:[args.node], obligations:{[args.obligation]:args.node}};
    await bindCatalogInvariant(current, entry, tree, {final});
    await saveDurable(state(directory), current);
    return {campaign:current.id, directory, active:!!active, milestone:id, check:entry.name, node:args.node};
  });
}


async function finalInvariantPaths(directory,current,tree) {
  const global=await read(join(directory,'global.json'));
  if(global.source!==current.baseline || digest(JSON.stringify(global.baseline))!==current.baseline)
    throw new Error('Original campaign baseline changed');
  return changes(global.baseline,tree);
}
