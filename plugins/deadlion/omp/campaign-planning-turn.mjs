import { digest, read } from './evidence.mjs';
import { chargeTokens, exhausted } from './execution.mjs';
import { campaignAuthorized, optional, reservation, state, withCampaignLock } from './refactor-state.mjs';
import { saveDurable } from './candidate-bundle.mjs';
import { bindingAdvice } from './mission-preflight.mjs';

function samePlanningCheckpoint(ctx,decision,current) {
  return current.id === decision.campaign && current.checkpoint === decision.checkpoint &&
    current.planHash === decision.planHash && current.status === 'ACTIVE' &&
    !current.pendingRestore && campaignAuthorized(ctx,current) && current.checkCatalog;
}

// There is no writable engineering task during a binding gap. Account the planning
// turn on the same campaign and emit at most one continuation per unchanged gap.
export async function planningTurn(ctx, decision, event, charge = false) {
  if (!decision?.bindable?.length || !decision.authorized || event.signal?.aborted ||
      ['error','aborted'].includes(event.last_assistant_message?.stopReason)) return;
  const {directory} = decision;
  return withCampaignLock(directory, async () => {
    const current = await read(state(directory));
    if (!samePlanningCheckpoint(ctx,decision,current) || await optional(reservation(directory))) return;
    const meter = current.execution;
    if (!meter || exhausted(meter)) return;
    if (charge) {
      if (!event.message?.usage && meter.tokenLimit == null) return;
      const reason = chargeTokens(meter, event.message?.usage);
      if (reason) current.planningStop = {reason,checkpoint:current.checkpoint};
      await saveDurable(state(directory),current);
      return;
    }
    const signature = digest(JSON.stringify([current.id,current.checkpoint,current.revision,decision.bindable]));
    if (current.planningRequest === signature || current.planningStop?.checkpoint === current.checkpoint) return;
    current.planningRequest = signature;
    await saveDurable(state(directory),current);
    const targets=decision.bindable.map(({milestone,path,obligation})=>`${milestone} → ${path} → ${obligation}`);
    return {decision:'block', reason:`Campaign ${current.id}: inspect the delegated baseline tests for these obligations:\n` +
      targets.join('\n')+'\n'+bindingAdvice};
  });
}
