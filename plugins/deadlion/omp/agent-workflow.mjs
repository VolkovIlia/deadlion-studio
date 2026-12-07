import {join} from 'node:path';
import {changes,digest,inventory,openTask,persist,read,save,snapshot,stateHome} from './evidence.mjs';
import {analyzerOnlyChange,protectedInputChanges} from './input-diff.mjs';
import {authorizeSetup,discover,projectPolicy} from './setup.mjs';
import {exhausted,executionSnapshot} from './execution.mjs';
import {activeOperation} from './operations.mjs';
import {campaignWorkspace,matchesReservation,optional,reservation,state,withCampaignLock} from './refactor-state.mjs';
import {contains,scopeList} from './coverage.mjs';
import {planSource} from './refactor-plan.mjs';
import {automateCampaign} from './campaign-automation.mjs';
import {currentApproval,operatorWait} from './approval-wait.mjs';
import {boundRefusal,observeInputs,repinApprovedCommand,requalificationDigest,requalify} from './requalify.mjs';

const negative = reason => ({status:'NOT VERIFIED',reason});
const safe = 'Keep existing permissions';
const allow = 'Authorize these checks';
const busy = task => activeOperation(task) || task?.lastOperation && !task.lastOperation.collected;

// A tool argument, timeout default, chat reply or headless fallback is not consent.
async function consent(ctx,question,signal){
  signal?.throwIfAborted();
  const host=ctx.toolContext?.hasUI ? ctx.toolContext : ctx;
  if(!host.hasUI || !host.ui)return false;
  if(host.ui.askDialog){
    const answer=await host.ui.askDialog([{id:'checks',header:'Verifier permissions',question,
      options:[{label:safe},{label:allow}],recommended:0}],{signal});
    const row=answer?.kind==='submit' && answer.results?.find(r=>r.id==='checks');
    return !signal?.aborted && row && !row.timedOut && row.selectedOptions?.length===1 && row.selectedOptions[0]===allow;
  }
  return !!host.ui.confirm && await host.ui.confirm('Verifier permissions',question,{signal})===true && !signal?.aborted;
}

function selection(project,components){
  const scopes=components ? JSON.parse(components) : Object.fromEntries(project.suites.filter(s=>s.proposedScope.length).map(s=>[s.id,s.proposedScope]));
  if(!scopes || typeof scopes!=='object' || Array.isArray(scopes))throw new Error('Expected suite ID to scoped paths mapping');
  for(const [id,paths] of Object.entries(scopes)){
    const suite=project.suites.find(s=>s.id===id);
    if(!suite || !scopeList(paths) || paths.includes('.') || paths.some(p=>suite.cwd!=='.' && !contains(suite.cwd,p)))
      throw new Error('Expected concrete project paths within the discovered suite: '+id);
  }
  return scopes;
}

export async function setupAction(ctx,args,signal,task){
  const project=await discover(ctx.cwd,{signal});
  const {root,fingerprint,suites,components}=project;
  const {setupApproval,checks=[]}=await projectPolicy(root,stateHome(),{signal});
  if(args.action==='setup')return {root,fingerprint,suites,components,setupApproval,checks,
    next:'Use campaign for isolated checks. Use approve_setup only if additional host-side project commands are needed; never infer root coverage.'};
  if(process.env.DL_ENGINEERING_POLICY)return negative('The configured engineering policy takes precedence; use its authorized checks.');
  const scopes=selection(project,args.components);
  if(!Object.keys(scopes).length)return negative('No scoped suite selected. Use an exact isolated plan test or specify concrete component paths.');
  const proposed=suites.filter(s=>Object.hasOwn(scopes,s.id)).map(s=>({argv:s.argv,cwd:s.cwd,scope:scopes[s.id]}));
  const existing=checks.map(({argv,cwd,scope})=>({argv,cwd,scope}));
  if(setupApproval && JSON.stringify(existing)===JSON.stringify(proposed)){
    if(task?.refactor){
      try {
        const tools=await observeInputs(task,{signal});
        if(!await repinApprovedCommand(task,tools,{signal}))
          return negative('Approved setup could not re-pin the live milestone; restore the operator policy bytes.');
      } catch(error) {
        return negative('Approved setup could not re-pin the live milestone: '+error.message);
      }
    }
    return {status:'ALREADY AUTHORIZED',next:'Use action=campaign; no additional approval is needed.'};
  }
  if(!await consent(ctx,`Authorize host execution of these project commands and native analyzers for ${JSON.stringify(root)}? Existing setup checks will be replaced.\n${JSON.stringify(proposed)}`,signal))
    return negative('No new host permissions granted. Use isolated checks or continue independent work.');
  await authorizeSetup(ctx,fingerprint,scopes,signal,save,stateHome());
  if(task?.refactor){
    try {
      const tools=await observeInputs(task,{signal});
      if(!await repinApprovedCommand(task,tools,{signal}))
        return negative('Approved setup could not re-pin the live milestone; restore the operator policy bytes.');
    } catch(error) {
      return negative('Approved setup could not re-pin the live milestone: '+error.message);
    }
  }
  return {status:'AUTHORIZED',next:'Call action=campaign in this turn. No slash command or restart is needed.'};
}

export async function reviewChecks(ctx,args,signal){
  if(args.components && args.node)throw new Error('Choose one review: component witnesses or a scoped replacement test');
  const request=args.node ? {milestone:args.milestone,path:args.path,node:args.node} :
    args.components ? {milestone:args.milestone,path:args.path,components:JSON.parse(args.components)} : undefined;
  const preview=await automateCampaign(ctx,{request},signal);
  if(preview.status!=='PROPOSAL')return preview;
  const token=preview.challenge??preview.next?.match(/^\/deadlion refactor automate ([a-f0-9]{64})$/)?.[1];
  if(!token)throw new Error('Cannot identify the exact check proposal');
  if(args.action==='plan_checks')return {...preview,challenge:token,next:'Use action=approve_checks for this exact proposed grant; prefer already authorized work.'};
  // A witness that only maps already granted checks to consumers adds no host
  // permission: attach it without asking the operator.
  if(preview.selfAuthorized===true)return automateCampaign(ctx,{approval:token},signal);
  const shown={campaign:preview.campaign,revision:preview.revision,replacement:preview.replacement,
    checks:preview.checks?.map(({argv,cwd,scope,milestones,type,requirement})=>({argv,cwd,scope,milestones,type,requirement})),
    invariantSuites:preview.invariantSuites,witnesses:preview.witnesses};
  if(!await consent(ctx,`Authorize these campaign verification commands and scopes?\n${JSON.stringify(shown)}`,signal))return negative('No new checks granted. Continue existing authorized work.');
  return automateCampaign(ctx,{approval:token},signal);
}

// A previously approved setup may replace an unstarted preflight, never the
// original bytes or allowance of a running campaign or a failed implementation.
export async function refreshPreflight(controller,ctx,task,plan,signal){
  if(!task?.preflightBlocker || task.state!=='WAITING' || task.refactor || task.refactorFinal || task.baselineCapture ||
      task.policyFile || task.last || busy(task) || exhausted(task) || task.cwd!==ctx.cwd || !task.git)return task;
  const {directory,root}=await campaignWorkspace(ctx.cwd);
  return withCampaignLock(directory,async()=>{
    if(controller.tasks.get(controller.session(ctx))!==task)throw new Error('Task selection changed; retry from the current selection');
    const current=await optional(state(directory));
    if(current && current.status!=='COMPLETED' || await optional(reservation(directory)))return task;
    const policy=await projectPolicy(root,stateHome(),{signal});
    if(!policy.setupApproval || policy.setupApproval===task.policy.setupApproval)return task;
    const baseline=await read(join(task.directory,'baseline.json')), tree=await snapshot(ctx.cwd,{signal});
    if(digest(JSON.stringify(baseline))!==task.baselineHash || tree.root!==task.root || tree.base!==baseline.base)throw new Error('Preflight baseline changed');
    const changed=changes(baseline,tree);
    if(changed.length && (changed.length!==1 || changed[0]!==plan ||
        !/^(?:\.dev-docs\/features\/[\w.-]+\/)?plan\.md$/.test(plan) || !(await planSource(root,plan)).steps))
      throw new Error('Refusing to rebaseline implementation changes; the original task and receipts are preserved');
    const next=await openTask(ctx,task.goal,undefined,signal);
    if(next.baselineHash!==digest(JSON.stringify(tree)) || next.policy.setupApproval!==policy.setupApproval)throw new Error('Checkout or setup changed during task selection');
    const prior=executionSnapshot(task);
    for(const key of ['analysisMs','deadline','tokenLimit','operationMs'])if(prior[key]!=null)next[key]=Math.min(prior[key],next[key]??Infinity);
    next.usage=prior.usage;next.supersedes={task:task.id,baseline:task.baselineHash,reason:'approved setup before campaign start'};
    signal?.throwIfAborted();await persist(next);
    controller.release(ctx,task);controller.tasks.set(controller.session(ctx),next);controller.rememberTask(next);
    await controller.prepareTask(next,ctx);
    return next;
  });
}

export async function reviewTools(controller,ctx,task,signal){
  const key=controller.session(ctx), wait=operatorWait(task), report=task?.last;
  if(!wait?.requalification || task.state!=='AWAITING_APPROVAL' || busy(task) || task.cwd!==ctx.cwd)
    return negative('No eligible verifier requalification for this task.');
  const evidence=await read(report.receipt), failure=report.failures.find(f=>f.requalification===wait.requalification);
  if(!boundRefusal(task,report,evidence) || !failure || !evidence.checks.some(c=>c.requalification===wait.requalification))
    throw new Error('The original requalification receipt changed');
  const guard=async()=>{
    signal?.throwIfAborted();
    if(controller.tasks.get(key)!==task || controller.checkoutConflicts.has(key) || busy(task) ||
        exhausted(task) || !await currentApproval(task))throw new Error('The requalification request is no longer current');
    if(task.refactor){
      const {directory}=await campaignWorkspace(ctx.cwd), active=await optional(reservation(directory));
      if(directory!==task.refactor.directory || !active || active.session!==key ||
          !matchesReservation(await read(state(directory)),active,task))throw new Error('Campaign reservation changed');
    }
  };
  await guard();
  const reason=failure.reason?.split('. Run /deadlion requalify ')[0];
  const observed=await inventory(task.root,task.policy,{signal});
  const changedInputs=[...new Set([...Object.keys(task.tools.inputs??{}),...Object.keys(observed.inputs??{})])]
    .filter(path=>JSON.stringify(task.tools.inputs?.[path])!==JSON.stringify(observed.inputs?.[path]));
  // A changed linter or language server is a tool identity, not an oracle.
  // Re-pin it and rerun; only protected/oracle/policy changes need the native question.
  const analyzerOnly=!protectedInputChanges(task.tools,observed,changedInputs).length &&
    analyzerOnlyChange(task.tools,observed).analyzerOnly;
  // The question authorizes the inputs observed now, not the digest of an older
  // refusal: an updated verifier or environment legitimately changes them.
  const challenge=requalificationDigest(task,observed,changedInputs);
  if(!analyzerOnly && !await consent(ctx,`Use these changed verifier inputs for ${task.id}? The existing refusal is retained.\n${reason}`,signal))
    return negative('Existing verifier pins retained. No verification result was accepted.');
  const apply=()=>requalify(controller,task,key,challenge,guard);
  const note=task.refactor ? await withCampaignLock(task.refactor.directory,apply) : await apply();
  return {status:'NOT VERIFIED',task:task.id,next:note+'. Run fresh verification.'};
}
