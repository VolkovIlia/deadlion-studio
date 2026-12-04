#!/usr/bin/env bash
# Replay a preserved shared-checkout deferral and its first manual retry. All
# writes go to private copies; absolute task, policy and receipt identities stay real.
set -eu
: "${3:?usage: bash omp_deferred_retry_field.sh CAMPAIGN_DIR DEFERRAL_JSON SECOND_GATE_JSON}"
export D=$(realpath "$1") RECORD=$(realpath "$2") GATE=$(realpath "$3")
export SRC=$(cd "$(dirname "$0")/../plugins/deadlion/omp" && pwd)
export H=$(dirname "$GATE") ROOT=$(jq -r .root "$D/plan-state.json")
[[ $(dirname "$RECORD") == "$D/deferrals" && $(dirname "$H") == "$(dirname "$(dirname "$D")")" ]]
scratch=$(mktemp -d "${TMPDIR:-/var/tmp}/dl-field-retry.XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
private="$scratch/refactoring/$(basename "$D")"
mkdir -p "$private" "$scratch/tmp"
cp -r --reflink=auto "$D/plans" "$D/deferrals" "$D/global.json" "$D"/checkpoint-*.json "$private/"
cp "$H/task.json" "$scratch/task.json"
# Undo only the later manual queueing and candidate additions in the private copy.
record="deferrals/$(basename "$RECORD")"
id=$(jq -r .milestone "$RECORD")
task=$(jq -r .task "$RECORD")
bundle=
while IFS= read -r candidate; do
    if [[ $(jq -r .task "$candidate/manifest.json") == "$task" ]]; then bundle=$candidate; fi
done < <(jq -r --arg id "$id" '.candidates[$id][]' "$D/plan-state.json")
[[ -n $bundle ]]
jq --arg record "$record" --arg bundle "$bundle" --slurpfile r "$RECORD" '$r[0].milestone as $id |
  .milestones[$id]="DEFERRED" | .blockers[$id]=({record:$record}+($r[0]|{task,inputs,tools})) |
  .candidates[$id] |= .[:index($bundle)+1]' "$D/plan-state.json" > "$private/plan-state.json"
mounts=()
while read -r file sha mode; do
    [[ $file != /* && /$file/ != */../* && $sha =~ ^[0-9a-f]{64}$ ]]
    cp "$H/checkpoint-bytes/blobs/$sha" "$scratch/$sha"
    chmod "$(printf '%o' "$((mode & 0777))")" "$scratch/$sha"
    mounts+=(--ro-bind "$scratch/$sha" "$ROOT/$file")
done < <(jq -r '.entries[]|select(.kind=="file")|[.path,.sha256,.mode]|@tsv' "$H/checkpoint-bytes/manifest.json")
export TMPDIR="$scratch/tmp" XDG_STATE_HOME=$(dirname "$(dirname "$(dirname "$D")")")
bwrap --ro-bind / / --dev /dev --proc /proc --unshare-net --bind "$scratch/refactoring" "$(dirname "$D")" \
    --ro-bind "$D/candidates" "$D/candidates" --bind "$TMPDIR" "$TMPDIR" --bind "$scratch/task.json" "$H/task.json" \
    "${mounts[@]}" node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
const {D,H,RECORD,GATE,ROOT,SRC}=process.env;
const {read,save,snapshot,digest}=await import(SRC+'/evidence.mjs');
const {classifyCampaign,retryDeferredMilestone}=await import(SRC+'/campaign-replay.mjs');
const hash=v=>digest(JSON.stringify(v)), state=D+'/plan-state.json', before=await read(state);
const {milestone,reason}=await read(RECORD),ctx={cwd:ROOT,agent:{kind:'main'},sessionManager:{getSessionId:()=>before.selection.session}};
const ref={directory:D,campaign:before.id};assert.equal(hash(await snapshot(ROOT)),before.checkpoint);
const first=await classifyCampaign(ctx,ref);assert.deepEqual([first.kind,first.milestone],['ready',milestone],JSON.stringify(first));
const queued=await read(state), history=queued.retryHistory[milestone];
assert.equal(history.length,1);assert.deepEqual(queued.results,before.results);assert.deepEqual(queued.candidates,before.candidates);
assert.equal(queued.checkpoint,before.checkpoint);assert.equal(history[0].reason,reason);
console.log('Clean owner handoff:',first.kind,milestone,'accepted:',Object.keys(queued.results).length,'checkpoint:',queued.checkpoint,'refusal:',history[0].receiptHash);
const gate=await read(GATE),fresh=await read(H+'/task.json');
const failures=gate.checks.filter(c=>['FAIL','NOT VERIFIED'].includes(c.status)).map(({name,status,reason})=>({name,status,reason}));
assert.equal(failures[0].reason,reason);assert.equal(gate.baselineHash,queued.checkpoint);assert.equal(gate.task,fresh.id);
fresh.last={receipt:GATE,receiptHash:hash(gate),source:gate.source,status:gate.status,paths:gate.paths,failures};
fresh.receipts=[GATE];delete fresh.lastOperation;fresh.policy=gate.policy;await writeFile(H+'/task.json',JSON.stringify(fresh));
const record='deferrals/'+randomUUID()+'.json',blocker={task:fresh.id,inputs:{},tools:{}};
await save(D+'/'+record,{milestone,...blocker,reason,receipt:GATE,checkpoint:queued.checkpoint});
queued.blockers[milestone]={...blocker,record};queued.retired[fresh.id]=milestone;queued.milestones[milestone]='DEFERRED';await save(state,queued);
await assert.rejects(retryDeferredMilestone(ctx,ref,{milestone}),/No eligible fresh retry/);
const next=await classifyCampaign(ctx,ref),final=await read(state);assert.notDeepEqual([next.kind,next.milestone],['ready',milestone]);
assert.equal(final.milestones[milestone],'DEFERRED');assert.deepEqual(final.results,before.results);assert.deepEqual(final.retryHistory[milestone],history);
console.log('Repeated refusal:',milestone,'DEFERRED; next:',next.kind,next.milestone,'accepted:',Object.keys(final.results).length,'refusal:',hash(gate));
JS
