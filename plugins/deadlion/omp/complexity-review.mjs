// Finite workload review. It does not prove asymptotics.
const work = new Set(["instructions", "cpu_time_s", "wall_ns"]);
const valid = n => Number.isSafeInteger(n) && n >= 1;
const exactKeys = (object, keys) => object && Object.keys(object).length === keys.length &&
  keys.every(key => Object.hasOwn(object, key));
const same = (a,b,keys) => exactKeys(a,keys) && exactKeys(b,keys) && keys.every(k=>a[k]===b[k]);
const interval = (check, max) => check.status==="VERIFIED" && Array.isArray(check.interval) &&
  check.interval.length===2 && check.interval.every(Number.isFinite) &&
  check.interval[0]>=0 && check.interval[0]<=check.interval[1] && check.interval[1]<=max;

function namedCaps(review, minimum) {
  return typeof review.capCheck==="string" && !!review.capCheck.trim() &&
    Array.isArray(review.capInvariants) && review.capInvariants.length>=minimum &&
    review.capInvariants.every(x=>typeof x==="string"&&x.trim()) &&
    new Set(review.capInvariants).size===review.capInvariants.length;
}

export function validSingleReview(review) {
  return review?.kind==="bounded-workload" && valid(review.maxInput) && review.maxInput>=4 &&
    typeof review.reason==="string" && !!review.reason.trim() && namedCaps(review,2);
}

export function validMultiReview(review) {
  const max = review?.maxInputs;
  return review?.kind==="bounded-multi-axis" && max && typeof max==="object" && !Array.isArray(max) &&
    Object.keys(max).length>=2 && Object.keys(max).length<=3 &&
    Object.entries(max).every(([k,n])=>/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)&&valid(n)&&n>=4) &&
    namedCaps(review,1) &&
    typeof review.reason==="string" && review.reason.trim();
}

function grid(axes, keys) {
  let coordinates=[{}];
  for (const k of keys) {
    if (coordinates.length*axes[k].length>128) return null;
    coordinates=coordinates.flatMap(p=>axes[k].map(n=>({...p,[k]:n})));
  }
  return coordinates;
}

export function boundedSweep(scaling, dimension, review, resource="work") {
  const single=validSingleReview(review);
  if (!single && !validMultiReview(review)) return false;
  const settings=scaling.settings??{}, axes=settings.dimensions??{}, keys=Object.keys(axes);
  const max=single ? {[dimension]:review.maxInput} : review.maxInputs, dist=settings.distributions??[];
  if (!exactKeys(max,keys) || !dist.length || (!single && ["axes","adaptive"].includes(settings.design)) ||
      keys.some(k=>!Array.isArray(axes[k]) || axes[k].length<4 || !axes[k].every(valid) ||
        axes[k].some((v,i)=>i>0&&v<=axes[k][i-1]) || axes[k].at(-1)!==max[k] || max[k]/axes[k][0]<4))
    return false;
  const points=grid(axes,keys);
  if (!points || points.length*dist.length>128) return false;
  const chosen=scaling.choice, checks=scaling.checks??[];
  const pointKey=p=>keys.map(k=>p[k]).join(",");
  const candidates=(settings.requirements??[]).filter(req=>req.implementation===chosen &&
    (resource==="memory"?req.metric==="peak_rss_kib":work.has(req.metric)) &&
    Number.isFinite(req.max)&&req.max>0);
  return candidates.some(req=>dist.every(distribution=>{
    const measured=new Set((scaling.rows??[]).filter(row=>row.phase==="confirmation" &&
      row.implementation===chosen&&row.distribution===distribution&&exactKeys(row.dimensions,keys)&&
      Number.isFinite(row[req.metric])&&row[req.metric]>=0).map(row=>pointKey(row.dimensions)));
    const verified=checks.filter(c=>c.implementation===chosen&&c.distribution===distribution&&c.metric===req.metric);
    const absolute=new Set(verified.filter(c=>c.max===req.max&&Array.isArray(c.point)&&c.point.length===keys.length&&
      interval(c,req.max)).map(c=>c.point.join(",")));
    if (!points.every(p=>measured.has(pointKey(p)) &&
        ((single && p[dimension]!==review.maxInput) || absolute.has(pointKey(p))))) return false;
    // At every slice of the full grid, vary one axis independently while
    // fixing all other dimensions. Require its predeclared growth limit.
    const limits=(settings.growth_limits??[]).filter(l=>l.implementation===chosen&&l.metric===req.metric);
    return keys.every(k=>points.filter(p=>p[k]===max[k]).every(to=>{
      const from={...to,[k]:axes[k][0]};
      const limit=limits.find(l=>same(l.from,from,keys)&&same(l.to,to,keys)&&
        Number.isFinite(l.max_ratio)&&l.max_ratio>0&&l.max_ratio<=(to[k]/from[k])**3);
      return limit&&verified.some(c=>same(c.from,from,keys)&&same(c.to,to,keys)&&
        c.max_ratio===limit.max_ratio&&interval(c,limit.max_ratio));
    }));
  }));
}

export function capEvidence(review, paths, checks) {
  if (!validSingleReview(review) && !validMultiReview(review)) return false;
  return checks.some(c=>c.name==="plan: "+review.capCheck&&c.status==="PASS"&&
    c.coverage?.type==="functional"&&paths.every(p=>c.coverage.paths?.includes(p))&&
    c.data?.code===0&&c.coverage.execution?.passed>0&&c.coverage.execution?.incomplete===false&&review.capInvariants.every(name=>
      c.coverage.invariants?.includes(name)&&
      (c.coverage.execution?.passedNames??[]).filter(x=>x===name).length===1));
}
