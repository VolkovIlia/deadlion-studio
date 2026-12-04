import { basename, dirname } from 'node:path';
import { componentManifest, contains } from './coverage.mjs';
import { offlinePytest, planCheckProposal, standingPlanChecks } from './plan-check-proposal.mjs';

const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const modulePath=p=>/(?:^|\/)(?:test_[\w.-]+|[\w.-]+_test)\.py$/.test(p);
const testModule=(files,p,tracked=true)=>modulePath(p) && (!tracked || !!files[p]?.[0]?.length) &&
  (files[p]?.[1]?.[0]&0o170000)===0o100000;

function componentOf(files){
  const roots=new Set(), mixed=new Set(['.','projects']);
  for(const path of Object.keys(files)){
    if(componentManifest.test(basename(path)))roots.add(dirname(path));
    const project=/^(projects\/[^/]+)\//.exec(path);
    if(project)roots.add(project[1]);
  }
  for(const root of roots)
    for(let p=dirname(root);p!=='.' && !mixed.has(p);p=dirname(p))mixed.add(p);
  return path=>{
    if(mixed.has(path))return;
    let dir=path;
    while(dir!=='.' && !roots.has(dir))dir=dirname(dir);
    return dir==='.' ? /^projects\/[^/]+/.exec(path)?.[0]??'.' : dir;
  };
}

export function scopedBaselineTest(files,path,file){
  const component=componentOf(files);
  return testModule(files,file) && component(file)===component(path);
}

function authorities(policy,step){
  const checks=[...policy.checks??[]];
  if(policy.tests)checks.push({type:'functional',argv:policy.tests,scope:policy.testsScope});
  return checks.filter(c=>c.type==='functional' && !c.eligibleFrom && step.scope.every(p=>c.scope?.some(s=>contains(s,p))));
}

function approvedCommand(check,entry){
  const {argv,cwd='.'}=check;
  if(cwd==='.')return same(argv,entry.argv);
  return argv[0]==='make' && same(['make','-C',cwd,...argv.slice(1)],entry.argv) ||
    argv[0]==='npm' && same(['npm','--prefix',cwd,...argv.slice(1)],entry.argv);
}

function isolatedCheck(entry,files,component){
  let argv=entry.argv;
  if(argv[0]==='pytest')argv=['python3','-m','pytest',...argv.slice(1)];
  if(entry.type!=='functional' || !offlinePytest(argv))return;
  const targets=argv.slice(3).filter(arg=>arg.split('::')[0].endsWith('.py')).map(arg=>arg.split('::')[0]);
  if(!targets.length || !targets.every(p=>testModule(files,p) && entry.scope.every(s=>component(s)===component(p))))return;
  return {...entry,argv};
}

function authorizeStep(task,step,files,component,{catalog,unsupported,stages}){
  const allowed=authorities(task.policy,step);
  const proposed=planCheckProposal({[step.id]:step},task.policy);
  if(proposed.unsupported.length){
    if(/^(?:python3?|pytest|bash|sh|npm|node|make)\b/.test(step.verify))unsupported.push(...proposed.unsupported);
    else if(allowed.length && !step.scope.includes('.'))stages.add(step.id);
    return;
  }
  if(allowed.length)stages.add(step.id);
  for(const entry of proposed.catalog){
    if(allowed.some(check=>approvedCommand(check,entry)))continue;
    const check=!task.policyFile && isolatedCheck(entry,files,component);
    if(!check){
      unsupported.push(`${step.id}: outside authorized component or offline baseline pytest targets: ${entry.argv.join(' ')}`);
      continue;
    }
    catalog.push(check);
    stages.add(step.id);
  }
}

export function launchProposal(task,spec,baseline){
  if(task.policy.autonomousPlanChecks)return standingPlanChecks(task,spec);
  if(task.policy.setupIssue)return;
  const component=componentOf(baseline.files), catalog=[], refusals={}, stages=new Set();
  for(const step of Object.values(spec.steps)){
    const start=catalog.length, unsupported=[];
    authorizeStep(task,step,baseline.files,component,{catalog,unsupported,stages});
    if(!unsupported.length)continue;
    catalog.length=start; // One stage's Verify pipeline is indivisible.
    stages.delete(step.id);
    refusals[step.id]=unsupported;
  }
  const denied=Object.values(refusals);
  if(denied.length && !Object.values(spec.steps).some(s=>!s.depends?.length && stages.has(s.id)))
    return {catalog:[],unsupported:denied.flat(),suites:[]};
  const suites=invariantSuites(spec,task.policy,baseline,stages,component);
  if(catalog.length || denied.length || suites.length)return {catalog,unsupported:[],suites,...(denied.length && {refusals})};
}

export function invariantSuites(current,policy,baseline,selected,component=componentOf(baseline.files)){
  if(selected && !selected.size)return [];
  const files=baseline.files, byComponent=new Map(), stages=new Map();
  for(const file of Object.keys(files).filter(p=>testModule(files,p,!!selected))){
    const root=component(file);
    if(!byComponent.has(root))byComponent.set(root,[]);
    byComponent.get(root).push(file);
  }
  for(const step of Object.values(current.steps)){
    if(selected ? !selected.has(step.id) : !/^(?:python3? -m )?pytest\s/.test(step.verify))continue;
    const root=component(step.scope[0]);
    if(!byComponent.has(root) || step.scope.some(p=>p==='.' || component(p)!==root))continue;
    if(!stages.has(root))stages.set(root,[]);
    stages.get(root).push(step.id);
  }
  const runners=new Set([policy.tests,...(policy.checks??[]).map(c=>c.argv)].filter(a=>a?.[1]==='-m' && a[2]==='pytest').map(a=>a[0]));
  if(runners.size>1)return [];
  const argvPrefix=[[...runners][0]??'python3','-m','pytest','-v'];
  return [...stages].map(([root,milestones])=>({milestones,cwd:'.',argvPrefix,testFiles:byComponent.get(root)}));
}
