# SlopZero engineering recovery in OMP

Install or upgrade through OMP Marketplace. For a locally linked release, verify the archive with `sha256sum -c deadlion-studio-4.6.8.tar.gz.sha256`, extract it and link its `plugins/deadlion` directory with `omp plugin link`. Restart OMP after updating either installation. [OMP Marketplace instructions](../README.md#omp) · [4.6.8 downloads](https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.6.8)

## OMP ownership and integration

OMP owns turns, Goals, permissions and cancellation. In a regular OMP session Deadlion works on demand. Use native OMP tools for ordinary requests, including in sessions with an existing campaign. For a Deadlion campaign the agent calls `deadlion_verify` directly to resume, verify, collect, cancel, revise or defer. Failed checks return receipts and recovery guidance to the agent. The verdict records whether the evidence passed, while OMP remains available for investigation and independent work.

The explicit `dl-omp` RPC runner manages unattended settlement and may request continuation through the stop hook under its own invocation budget. A runner that settles without a complete receipt exits nonzero. [OMP extension lifecycle](https://github.com/can1357/oh-my-pi/blob/v19.2.1/docs/extensions.md) · [OMP RPC goals and settlement](https://github.com/can1357/oh-my-pi/blob/v19.2.1/docs/rpc.md)

## Execution policy and user controls

| Limit | Interactive default | Behavior |
| --- | --- | --- |
| Task elapsed time | Unlimited | A configured `seconds` limit bounds verification. The explicit RPC runner also applies it to its managed run. |
| Total engineering analysis | Unlimited | An explicit `analysisSeconds` budget is charged across the mission. |
| Task tokens | Unlimited | The managed RPC runner checks an explicit `tokens` budget against reported usage, including identified children. |
| Corrective attempts | No fixed number | Fresh evidence can continue. Old explicit `maxCorrections` remains a bound on automated corrections. |
| Technical operation timeout | 120 seconds per verifier subprocess | `operationSeconds` sets an approved finite bound. The inline stop hook has a short verification slice. Use the existing `deadlion_verify` tool for longer checks. |
| Unattended RPC invocation | Operator-specified | `dl-omp --seconds N` bounds one invocation and still validates the receipt and checkout. `--resume` reopens the original OMP session. |
| Evolution | Finite approved policy | The existing isolated evaluator still needs pinned training, holdout, iterations and wall time. It runs on demand and retains its own constraints. |
| Program resources | Approved contracts and gates | Recovery does not modify the approved thresholds, oracles, scopes or evaluator. |

Use `/deadlion budget` to inspect the remaining budget. To adjust it between runs, use `/deadlion budget seconds 900`, `analysisSeconds 240`, `tokens 50000` or `operationSeconds 180` with the same command prefix. `seconds` and `analysisSeconds` set new remaining time. `tokens` sets a cumulative ceiling. The operator may set task limits to `unlimited`; subprocess timeouts remain finite. Budget adjustments are recorded with the original task ID, baseline, usage and evidence. Use `/deadlion resume` when needed, or `dl-omp --resume ID --seconds N` in RPC. Use `/deadlion stop` or OMP cancellation to interrupt.

## Verification and recovery

The gate persists scoped check outcomes before choosing another action. The record includes the failure category, diagnosis, signature, recommendation, relevant checkout identity and receipt. Failure categories distinguish implementation, verification, performance, architecture, tools, environment, planning and resource interruptions. Recovery recommends correcting the defect, inspecting the environment or oracle, reconsidering the representation or workload, splitting the work, using the long-check tool, replanning or deferring. The main agent can use existing Computer Science, profiling, scaling and LSP tools, or delegate focused investigation through OMP. The independent evaluator and application contracts are unchanged.

A new passing check or an improved measured deficit relative to the recorded best counts as evidence. A first distinct diagnosis can justify investigation. Changed source bytes, reworded messages and alternating already-seen check outcomes cannot renew the same strategy. Normalized diagnostic signatures and a short history detect repeated states and A/B cycles. A selected strategy counts as dispatched only when its uniquely identified continuation appears in OMP's model context; a continuation the host does not schedule does not consume an attempt. Bounded recent summaries keep sessions compact. Full gate receipts remain in the existing evidence store. Recovery derives its recommendations from the result and leaves the engineering choice to the agent. Scripted tests exercise the mechanism and do not evaluate a model's reasoning.

An expired technical verifier operation produces a local check failure with its actual command name and cause. It does not mark the result verified or expire the mission. The remaining analysis envelope and other applicable checks stay available. Mandatory coverage, structural ratchets, approval identity, performance contracts and final workspace fingerprints still apply.

In the explicit RPC runner, a repeated failure can produce an OMP continuation when the recovery strategy has an unused alternative. Repetition after the available strategies are exhausted and detected cycles defer the stage when independent work is available. Otherwise the engineering result stays incomplete. OMP still owns continuation, cancellation and the configured resource limits.

For a deferred stage, Deadlion records the failure receipt and any missing file explicitly named both in the failed check's arguments and its diagnostic, resolving its path from the check's working directory within the project. After an independent stage advances the verified checkpoint, a change to that recorded file makes the deferred stage eligible again. Unrelated edits do not trigger it; cancelled stages and stages with unverified prerequisites stay excluded. A previously absent executable named by an approved command is also reconsidered when it becomes available, but running a newly installed executable still requires the appropriate requalification. A replacement of an existing protected oracle is not authorized by that operation.

### Autonomous verification

The agent calls `deadlion_verify` before delivery. The tool returns failed checks, missing coverage and the receipt. If a local tool-call slice expires, start a session-owned full gate with `{"action":"operation","op":"start"}`. Use the returned operation ID with `op: "collect"` (or `status`/`cancel`). Pending is not a verdict; collection validates the source and pinned verification context. Start a known long check with the operation tool, wait on its native OMP job, and collect the result by operation ID. An interrupted or cancelled job is never a completed sample; restart the check in the same task after a session restart. Evaluator scratch is owned under the private Deadlion cache, rather than deleting arbitrary `/tmp` paths. The agent runs native tests and fixes failures within OMP's existing permissions. For production changes, functional acceptance uses an independent pinned check or workload oracle with matching scope. Ordinary shell test output supports diagnosis. Production and test changes may be split into independently verifiable stages when a changed test would otherwise be its own oracle.

An approved functional check's path scope is an operator attestation, not measured line, branch, or behavioral coverage; receipts label it accordingly. A direct `cargo test --lib` check cannot certify non-Rust artifacts merely through its scope, except Cargo manifests and lockfiles under the existing shared-boundary rules. Use separately approved checks for scripts, data and reports. Other commands' scopes remain attestations too: the verifier does not yet prove that a test exercised each artifact or prevent every self-referential receipt.

`/deadlion status` shows the effective policy and warns when a repository policy exists but has not been approved. For an existing standalone task, the operator can use `/deadlion policy propose <JSON array of artifact checks>` and `/deadlion policy approve <challenge>` to add checks without replacing the baseline or relaxing previous obligations. Campaign-wide policy revision requires separate review.

For packaging, corpus, acceptance and verification-metadata files, use a pinned `type: "artifact"` check with an exact project-relative `scope`, a human-readable `requirement`, and an executable `argv`. The receipt records the approved command, requirement, exit status and output; metadata files cannot be certified by broad functional suite scope. This is scoped executable evidence, not a proof that the checker itself is correct. Artifact receipts may be imported only under the existing same-checkout, pinned-input, baseline and test-only rules.

For a Rust suite with intentionally ignored tests, keep the approved `tests` command and scope unchanged, and add two functional checks with the same `scope` and a shared `testGroup`. The normal check declares exact `expectedSkipped` test identities; the audit declares the same identities in `verifiesSkipped`. Both checks must use the same Cargo command, target selection, working directory and harness arguments; the audit adds `--ignored` after `--`. The verifier composes their scope only when the normal run has exactly those skips and the audit actually passes each one. Ambiguous test names across Cargo targets cannot be distinguished from harness output and are rejected; select a specific target or use unambiguous names. An unexpected skip, absent or failing audit, incompatible scope, or stale receipt leaves the scope `NOT VERIFIED`. This does not reduce the approved scope or make a partial run sufficient on its own.

For Python import-test grouping, the agent calls `deadlion_verify` with `action: "characterize_imports"`, the `path` of the test under `tests/` and, when relevant, its `ratchet` path. It runs the returned command through OMP's native Bash tool. The checker supports an existing `test_a_module_imports` parametrized on `MODULE_NAMES` and a grouped replacement that preserves the discovery code, imports each name in order and aggregates tracebacks at the end of the group. It compares the source with the original Git blob and initial snapshot, checks a 1,376-name trace with two injected failures and runs the full affected file in pytest. A passing receipt covers those exact files and the observed checkout. A different pattern or missing runner leaves the check pending.

### Scoped test evidence from another OMP run

When a functional scope is missing, `deadlion_verify` looks up the most recent eligible receipt for the current checkout fingerprint. The agent can attach a known receipt explicitly by calling the same tool with `action: "import_receipt"` and the absolute local `receipt` path. This also works for eligible 4.6.5 receipts created before automatic lookup was available. The active task keeps its ID, OMP session, policy and original baseline. The integration applies no new operator approval step.

Reuse requires both tasks to share the same checkout and evidence store. Deadlion checks the exact workspace fingerprint, receipt digest, donor task, pinned policy and recorded verifier inputs. The observed command must match the approved scope and show a nonempty test run without skips. A test-only edit can use a check recorded after the edit; production changes also require the same original baseline. Build and shared interface checks retain their existing coverage requirements. The active task still runs its applicable gates. A different worktree or changed verification inputs require a fresh check. The hashes detect stale evidence within the local user account and provide no isolation from other processes with the same OS permissions.

### Recovering from an LSP failure

Recovery tells the agent which file needs native `lsp` diagnostics and directs it to run `deadlion_verify` again in the active session. A complete diagnostic response from the required server can clear a recorded failure when the checkout fingerprint matches before and after the query. Incomplete responses and reports from other servers leave the semantic check unresolved. A later source edit requires fresh diagnostics. Functional coverage and the remaining checks still apply.

## Campaigns, independent work and replanning

The agent writes a Markdown DAG with `Status: active` and passes its project-relative `path` (or the documented `plan` alias) to `deadlion_verify` with `action: "campaign"` before implementation. Milestone validation identifies missing required fields by name. The user's original goal and baseline are retained. The agent verifies each milestone with the same tool and receives the next ready stage. A campaign reaches `VERIFIED` when every required milestone and the final cumulative gate pass.

Campaign state carries the original goal, base snapshot, policy, content-hashed stage receipts, checkpoints, current plan and budget. Each stage has its own task ID and the same campaign ID. Per-stage checks run when they cover the stage or an affected interface. Paired split-suite checks are required together when their common scope applies. Unscoped checks and final cumulative checks remain applicable. Verified stages are immutable. The original overall baseline is preserved even when a new plan checkpoint is recorded, and final verification reruns the original policy against the intended cumulative checkout rather than inferring mission success from unrelated tasks. The comparison report distinguishes code verification from external acceptance and always labels hardware and human acceptance `NOT_RUN`; code checks cannot infer them.

Global and milestone structural baseline scans use the smaller of the operation timeout and remaining campaign time or analysis budget. An exhausted budget or cancelled scan leaves the corresponding baseline or reservation pending. The comparison report reuses structural measurements from the final receipt for the exact checkout and records `NOT MEASURED` if a fresh scan cannot run. [Issue #4](https://github.com/VolkovIlia/deadlion-studio/issues/4)

After a recorded failure, the agent can use `action: "defer"` to select a ready independent stage at a clean checkpoint. Dependent stages wait for fresh verification. A dirty candidate can be preserved in a byte-verified bundle. Automatic restoration requires the operator to identify an exclusive checkout using the approved absolute `isolatedCheckout` policy; staged changes or uncertain ownership stop automatic restoration. Otherwise repair the work or use OMP's isolated worktree workflow. Reapplied candidates must pass against the last verified checkpoint; application alone does not advance it.

With a recorded failure the agent can use `action: "replan"` with the revised `plan` text and a `reason`. New prerequisites must stay within their parent scopes, preserve the goal, checks, dependencies and prior results, and pass cycle validation. The revision and cause are recorded against the checkpoint.

Use `/deadlion status` for the current task, goal, milestone, budget and recent recovery, and `/deadlion refactor status` for the DAG. `/deadlion report` exposes the receipt. State and history live with the original task or campaign under `$XDG_STATE_HOME/deadlion`, or `~/.local/state/deadlion`.

## Migration and limits

Existing tasks retain configured limits, policy, evidence and checkout baseline. Legacy `AWAITING_APPROVAL` tasks resume with the original ID. The agent receives the outstanding checks and continues through the standard verifier. Add `--seconds` to unattended `dl-omp` invocations.

The agent can resume a selected campaign through `deadlion_verify` with `action=resume_campaign`. To select it at startup in unattended RPC, run `dl-omp --resume ID --campaign-run --seconds N "Continue the refactoring campaign"`. If OMP lists the installed skills but omits `/deadlion`, enable the extension with `omp plugin enable deadlion-studio`. For local development, `--extension PATH` loads a specific OMP extension entry point. Changes to checker grants use the exact proposal challenge and OMP’s tool approval mode and per-tool policy.

An unfinished task is not automatically replaced when a new prompt observes an unexpected Git revision. A commit of the same previously verified checkout bytes can retain the original task; other revisions require review. Use `/deadlion continue` or `/deadlion resume` after reviewing the changes to keep the original baseline, or `/deadlion new` to explicitly start separate work. The original task and receipts are retained. The verified-byte comparison is not a complete provenance ledger for arbitrary commits.

For a task started before a first Git commit, incremental analysis compares changed source files with the original snapshot, even after a repository is initialized or the first commit is created. A campaign can start from an unchanged snapshot in an unborn Git worktree. After the operator commits a verified milestone, use `/deadlion refactor reconcile` before the next stage. This does not create a comparative Git baseline: the snapshot contains fingerprints rather than restorable historical files, and performance comparisons requiring an approved revision remain unverified.

### Resume after a plugin update

When the installed integration changes during a running OMP process, Deadlion records `AWAITING_RESTART · NOT VERIFIED` and leaves continuation to OMP. Authorized independent work can continue. Restart OMP and reopen the **same** session when ready to verify. Use `omp --resume SESSION_ID` or OMP's session picker. Keep the current checkout and its edits in place.

The restarted process runs the gate against the original baseline with the updated integration. A fresh receipt records both integration identities. Analyzer executables, pinned policy and verification inputs must still match. Autonomous work re-pins a Core-only update and reruns the gate. The OMP runtime is not a verification input: a newer OMP version and binary continue the same task, record the new runtime, and leave the baseline and earlier receipts intact. If OMP restores a native Goal as paused, resume it with its native control. A campaign's final receipt must match the loaded verifier.

When a pinned analyzer, the Deadlion Core or an approved verification input changes, the gate identifies the changed tool names or input paths and remains `NOT VERIFIED`. Review the change and run `/deadlion requalify <challenge>` to continue the same task; a protected oracle cannot be requalified, and a policy change is never silently approved. An OMP upgrade never requires requalification.

Recovery runs within an active OMP session and its existing permissions. Missing dependencies or unsatisfied requirements leave the result incomplete when available alternatives run out. Scripted transport validates this lifecycle and the evidence checks.

## Reproduce

```sh
node --test tests/test_*_omp.mjs
python3 tests/omp_recovery_smoke.py
python3 tests/omp_runtime_upgrade_smoke.py
python3 tests/omp_moved_checkout_smoke.py
python3 tests/omp_long_campaign_smoke.py
python3 tests/omp_refactoring_smoke.py
python3 tests/omp_engineering_smoke.py
python3 tests/omp_task_input_smoke.py
```

The live recovery fixture uses OMP and scripted loopback transport. It asserts more than two productive corrections, cycle detection, operation timeout recovery, deferred and waiting stages, independent work, controlled decomposition and final verification, original baseline retention, budget extension, preservation of dirty worktrees and native Goal continuity. The long-campaign fixture checks twelve milestones and recoverable failures in unattended RPC and native Goal modes, eighteen productive corrections within one task, automatic reconsideration after a missing configuration file is provided, and an unborn campaign continued after the operator's first commit. GitHub CI includes these fixtures for its pinned OMP versions.

The import recovery fixture deliberately tries a grouping that drops failures, fixes it after the verifier rejects it, invalidates the first passing receipt with a source edit and reruns verification before delivery. The receipt-transfer fixture uses two actual OMP processes against one checkout. The Pyright recovery fixture continues after a repeated failure, repairs the file, verifies fresh diagnostics and checks that a subsequent source edit invalidates the result. The campaign fixture starts and advances stages through model tools. [Release test results](https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.6.7)

### Reviewed dependency exclusions

A complete `benchmark.dependency_paths` declaration is not by itself permission to ignore arbitrary new paths. For known unrelated artifacts, add their exact project-relative paths to `benchmark.reviewed_non_dependency_paths` in the **approved Git revision**. No directory prefix or filename heuristic is used for exclusions. Changed benchmark inputs, dependencies, contract files and unknown paths select the benchmark; baseline capture and cumulative verification select every contract. The gate receipt records the selection rationale even when no benchmark runs. Separate artifact checks remain required.


### Additional verification artifacts

A project's `.deadlion/policy.json` is never automatically executed. The status, agent context, and gate receipt identify the effective policy hash and whether the project file is inactive. In a standalone mission, the operator may add exact existing artifact paths with `/deadlion policy propose <JSON array>`, then `/deadlion policy approve <challenge>`. The original baseline and prior receipts are retained; previous PASS is not acceptance under the revised policy. Commands must already resolve and are pinned at proposal/approval.

For a checksum manifest, approve the actual manifest check executable (for example `python3 scripts/manifest.py --check` when the repository provides it). For acceptance metadata, approve a separate executable that verifies claimed PASS rows against independent, pinned execution evidence and required artifacts. A JSON parse, file existence, or old unbound log is not proof; human and hardware checks remain NOT_RUN without actual acceptance. The integration fixture tests both paths, including a stale manifest and an invented hardware PASS. Campaign-wide policy revision additionally binds the owning campaign and checkpoint, as described below.

### Scoped algorithmic evidence

A bounded Rust call-path observation identifies the collection, entry symbol and related source files. Its scope is heuristic, not a proof of complexity: indirect dispatch, ambiguous names, omitted files and bounded search may hide relevant paths. An algorithmic check must cover all observed witness files and cite the exact approved contract. For each declared distribution it must measure an isolated dimension at three or more confirmation sizes, including both endpoints of a verified predeclared growth limit. A correlated sweep of two axes or a successful fixed-size correctness test cannot discharge the risk.

### Research claims

Use an explicit `claims[].required_max` map when the intended deployment requires evidence at particular sizes (e.g. `{"n":25000}`). Claims are separate from correctness and resource verdicts. The declaration, observed finite ranges, and status are recorded in `claim_evidence`; even an empirically supported model does not prove a mathematical bound or unobserved assumptions.

### Resume an interrupted verifier operation

A fully sealed operation may be collected after restarting the same OMP session. Its stored operation record and task pointer must agree, the original owner must be gone (or have parked the result), and the receipt must pass the normal source, policy, tool and contract identity checks again. Interrupted or cancelled workers never provide a completed sample. Resume the owning session and collect the recorded operation ID, or run a fresh operation on the original task. Do not edit task.json. A clean process shutdown stops pending workers; it can retain only completed evidence. Explicit cancellation and exhausted mission budgets remain fail-closed.

For legacy verifier/configuration migration, restart the original OMP session after installation and approved LSP profile repairs. Configuration drift and the loaded verifier identity are separately recorded, including home and custom profile configuration. When the loaded Core alone changes, an autonomous run re-pins it, preserves the original baseline and receipts, and requires fresh verification. Changes to trusted inputs still follow the verification policy.

### A moved checkout must not lock the chat

If an unfinished mission has an unreviewed Git revision, Deadlion records NOT VERIFIED and allows normal conversation and native read/grep/find/ls inspection. Editing, arbitrary shell execution, verification and delegation are blocked until the operator reviews the changes. It never aborts a new chat prompt or rewrites the editor to force a command. Run `/deadlion resume` or `/deadlion continue` after reviewing the current HEAD; the acknowledgement is bound to that exact revision and branch, retaining the original baseline and historical receipts. Any later unreviewed revision needs another decision. `/deadlion new` explicitly starts a distinct task. Campaigns still require their checkpoint recovery commands. A reviewed revision is not a PASS.

Contract approval freezes the selected inputs; it does not review a new checkout. If a late contract arrives in a new commit, approve the contract and explicitly review HEAD using `/deadlion resume` before running `/deadlion verify`. The original baseline is retained.

### Explicit Rust compiler-equivalent evidence

A clean Rust LSP summary remains INCONCLUSIVE unless the host provides a document-version and workspace-bound completion observation. If an operator accepts a scoped compiler substitute, add an approved check with type `rust-compiler`, server `rust-analyzer`, exact Rust source paths in scope, and argv `["cargo","check","--workspace","--all-targets","--offline","--message-format=json"]`. The gate requires completed Cargo JSON and target records, never just exit zero. The receipt preserves the original unverified LSP status and identifies the substitute; this is not proof of editor-buffer freshness or untested configurations. Fresh error observations cannot be overridden. Normal functional and invariant checks remain mandatory.

Campaigns also accept additive artifact checks while their owning milestone is stopped, or while the final cumulative task is incomplete. The operator challenge binds the campaign ID, original baseline, current checkpoint, plan, exact proposal and input identities. The campaign journal is authoritative; later milestones and the final cumulative gate inherit the approved checks. Past milestone receipts are kept as historical evidence, not rewritten. Existing scope and budget restrictions remain in force.

The stop hook routes approved multi-sample, relative-resource and load/scaling contracts directly to the long-operation path; a short fixed-size check may still discover a longer operation dynamically. Pending polling and collection do not consume correction attempts. This avoids launching a known expensive experiment only to kill it at the hook boundary.


### Scratch lifecycle and storage recovery

Each OMP evaluator has a private cache-root lease (schema 3). The controller's process-group launcher delegates to a separate Linux subreaper guard before launching the evaluator. On tool cancellation, evaluator exit, or controller/launcher death, the guard drains its own descendants (including children which changed process groups or sessions). Native isolated candidate runs use unique registered systemd service identities; the guard stops outstanding services before recording a durable drain proof. The service validates its lease and observes guard liveness. This is lifecycle ownership of trusted verifier processes, not a general sandbox for arbitrary same-UID programs.

If the guard itself is forcibly killed or the drain proof cannot be recorded, cleanup is conservative: retain the affected lease, rather than deleting files potentially in use. Reaping never scans unrelated temporary directories. Default storage is the private XDG cache location; its actual filesystem and quota depend on the host. A failed quota operation records the stage, stderr and errno and requires environment recovery, never a new baseline. The dedicated native OMP storage smoke injects EDQUOT and ENOSPC separately through a fixed fixture tar executable, then restores storage availability and verifies the same task.

### Native Rust diagnostic freshness

On the specifically qualified OMP runtime the adapter uses the existing OMP LSP client, not a separate language server. A full pull report requires the exact canonical workspace and document version, loaded crate membership, idle progress, and matching server-side document text before/after the request. Unqualified runtime, unsupported server capability, incomplete or stale results remain INCONCLUSIVE. The required native CI fixture uses a real rust-analyzer installation and checks error, repaired document, stale edit and repaired document again in one OMP session. Cargo substitution remains explicitly operator-approved and distinct from LSP PASS.
