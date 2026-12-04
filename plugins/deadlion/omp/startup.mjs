// A model turn may start before the checkout decision is known. Keep its original
// prompt (including attachments) in OMP; only the owning turn can collect policy.
export const preparing = 'Deadlion is preparing this request. Call deadlion_verify action=prepare if available, or end this turn; the session will continue automatically. Do not act before receiving the policy. Continue the original request, including its attachments. Preparation is not verification.';
export const preparationSignal = Symbol('Deadlion startup signal');
const parents = new Set(); // Subagents have their own extension instance.
const refusal = "Execution refused: request preparation has not issued a policy.";

export function refusedCommand(event) {
  const bytes = Buffer.byteLength(refusal);
  return {result:{output:refusal,exitCode:1,cancelled:false,truncated:false,totalLines:1,outputLines:1,
    totalBytes:bytes,outputBytes:bytes,...(event.type === "user_python" && {displayOutputs:[],stdinRequested:false})}};
}

// Hold only totals while a task is being selected. Any missing provider
// measurement stays unknown; a later positive sample cannot cover it.
function meter(job,usage) {
  const sum = job.usage ??= {totalTokens:0};
  for (const field of ['input','output','cacheRead','cacheWrite'])
    sum[field] = (sum[field] ?? 0) + (usage?.[field] ?? 0);
  if (!(usage?.totalTokens > 0)) job.unmetered = true;
  sum.totalTokens = job.unmetered ? 0 : sum.totalTokens + usage.totalTokens;
}

async function account(job) {
  if (!job.usage) return;
  const usage = job.usage;
  delete job.usage;
  await job.account(usage);
}

// Stop waiting on a host callback, not on the underlying owned work.
async function within(promise,ms,signal) {
  let timer, interrupt;
  try {
    signal?.throwIfAborted();
    return await Promise.race([promise,new Promise((resolve,reject) => {
      timer = setTimeout(resolve,ms);
      interrupt = () => reject(signal.reason);
      signal?.addEventListener('abort',interrupt,{once:true});
    })]);
  } finally {
    clearTimeout(timer);
    if (interrupt) signal?.removeEventListener('abort',interrupt);
  }
}

export class Startup {
  jobs = new Map();
  constructor(slice = Number(process.env.DL_STARTUP_SLICE_MS)) {
    this.slice = Number.isFinite(slice) && slice >= 1 ? Math.min(slice,12000) : 12000;
  }

  blocked(key,ctx) {
    if (this.jobs.has(key)) return true;
    for (const job of parents)
      if (job.key === key || ctx.agent?.kind === 'sub' && job.agent === ctx.agent.parentId) return true;
    return false;
  }

  remove(key,job) {
    parents.delete(job);
    if (this.jobs.get(key) === job) this.jobs.delete(key);
  }

  async begin(key,ctx,run,charge) {
    const prior = this.jobs.get(key);
    prior?.abort.abort();
    const job = {key,abort:new AbortController(),agent:ctx.agent?.id,cwd:ctx.cwd,account:charge};
    job.window = Math.min(4000,Math.max(250,this.slice));
    this.jobs.set(key,job);
    parents.add(job);
    const scoped = Object.create(ctx,{[preparationSignal]:{value:job.abort.signal}});
    job.done = (async () => {
      if (prior) { await prior.done; await account(prior); this.remove(key,prior); }
      job.abort.signal.throwIfAborted();
      return run(scoped,job);
    })().then(result => ({result}),error => ({error}));
    const ended = await within(job.done,this.slice);
    if (!ended || this.jobs.get(key) !== job) {
      job.detached = true;
      return {message:{customType:'deadlion.preparing',attribution:'agent',display:false,content:preparing}};
    }
    this.remove(key,job);
    if (ended.error) throw ended.error;
    return ended.result;
  }

  charge(key,usage) {
    const job = this.jobs.get(key);
    if (!job) return false;
    meter(job,usage);
    return true;
  }

  async stop(key,signal) {
    const job = this.jobs.get(key);
    if (!job) throw new Error('No owning request preparation');
    const ended = await within(job.done,job.window,signal);
    job.abort.signal.throwIfAborted();
    if (ended?.error) throw ended.error;
    job.delivering = Boolean(ended);
    job.continuation = ended ? ended.result.message.content : preparing;
    return {decision:'block',reason:job.continuation};
  }

  async collect(key,ctx,signal) {
    const job = this.jobs.get(key);
    if (!job || job.cwd !== ctx.cwd || job.agent !== ctx.agent?.id || ctx.agent?.kind === 'sub')
      throw new Error('No owning request preparation');
    // Tool cancellation interrupts collection, not the original user request.
    const ended = await within(job.done,job.window,signal);
    if (!ended) return preparing;
    job.abort.signal.throwIfAborted();
    if (this.jobs.get(key) !== job || job.collecting) throw new Error('Request preparation already collected or replaced');
    job.collecting = true;
    try {
      await account(job);
      job.abort.signal.throwIfAborted();
      if (ended.error) throw ended.error;
      return ended.result.message.content;
    } finally { this.remove(key,job); }
  }

  async cancel(key,retire = false) {
    const job = this.jobs.get(key);
    if (!job) return true;
    job.abort.abort();
    const finished = job.done.then(async () => {
      if (this.jobs.get(key) === job) await account(job);
      this.remove(key,job);
      return true;
    });
    const settled = await within(finished,Math.min(this.slice,250));
    if (!settled && retire) this.remove(key,job);
    return Boolean(settled);
  }
}
