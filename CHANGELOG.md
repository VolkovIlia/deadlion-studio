# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and each plugin follows
[Semantic Versioning](https://semver.org/).

## [Unreleased]

- Update the independently versioned Deadlion TRIZ package to 4.1.11 from the verified ChatGPT 4.1.10 distribution: add the self-contained core, explicit runtime probe and healthcheck, retained compatibility solvers, standard/Codex manifests, and packaged resources.
- Support Oh My Pi's native `read`/`skill://` mechanism in TRIZ diagnostics with reader-specific provenance and controls. Document OMP discovery and optional manual-only auxiliary skills without introducing unsupported frontmatter or runtime dependencies.
- Expand native TRIZ Marketplace lifecycle coverage to every skill and reference, exact installed content, optional manual selection, scope isolation and upgrades; run diagnostic regression cases in the repository test suite.

## [4.6.93] - 2026-12-14

- Release Deadlion TRIZ 4.1.0 as a fully English, separately installable skills-only plugin through the existing Marketplace. The core version is advanced for the shared repository release; core verifier behavior is unchanged.
- Translate the complete ARIZ workflow, 39 contradiction parameters, 40 inventive principles, cusp catastrophe model and Bartini LT reference. Correct the cusp sign and stability conditions and qualify nonstandard dimensional heuristics against physical validation.
- Provide an OMP package manifest, standalone installation and invocation instructions for OMP and Claude Code, and release version consistency checks.
- Exercise native Marketplace installation, installed skill/reference discovery, user and project scopes, upgrade and uninstall in the existing live OMP CI matrix; guard English content and reference links with static regression tests.

## [4.6.92] - 2026-12-14

- Verify native plan execution and resumed reads independently of OMP's plain or line-prefixed display format; preserve exact fixture content and successful completion checks.

- Bound Deadlion-owned native LSP waits even when the host ignores cancellation. Retain the in-flight slot until settlement so retries cannot multiply stalled requests or accept late diagnostics (#65).
- Limit opportunistic LSP observation snapshots to a short budget and skip competing whole-tree scans. The verification gate still requires its existing evidence. Document the separate native OMP pre-execution wait and field-reproduction limits.
- Fail closed at the final campaign gate when any analyzer batch has incomplete Python project graph context or Rust project call paths. Preserve individual batch coverage and resource-limit evidence rather than treating a partial graph as a successful scan (#64).
- Add regression coverage for uncooperative cancellation, queued cancellation, snapshot fan-out, and incomplete project analysis.

## [4.6.91] - 2026-12-10

- Deliver final verification results through native OMP jobs. On failure, return the receipt and recovery guidance so the agent can diagnose the issue, register and verify a scoped follow-up, and rerun the full gate.
- Verify accepted changes to pytest oracles against authenticated checkpoint history. Require reviewed replacement tests and retain negative-control evidence. Bind exact invariant checks to the final checkout.
- Preserve structural limits for Bash functions and recover measurements from the original baseline. Give final isolated pytest runs a bounded retry for analysis timeouts.

## [4.6.90] - 2026-12-10

- Keep ordinary OMP requests and tools available in sessions with Deadlion enabled, including sessions with a persisted campaign.
- Let the OMP agent resume campaigns, start and cancel verification, wait on native OMP jobs, and collect receipts through `deadlion_verify`. Failed checks return guidance the agent can act on.
- Route verification authorization through OMP tool approval and preserve exact scope and input checks.
- Isolate contract generation from the live checkout, preserve approved codegen tooling, and make RPC collection durable when notifications are unavailable.

## [4.6.89] - 2026-12-08

- Final campaign pytest verifies the accepted checkpoint chain and runs the actual final candidate, retaining explicitly historical differential evidence and requiring all prior test nodes to pass. Later accepted append-only or formatting-only oracle changes retain their proof; weakened definitions and tampered checkpoint blobs are rejected.
- Bind final test coverage and interface witnesses to authenticated accepted bytes and fresh checks, including test-only milestones and accepted untracked inputs.
- Batch large Python analyzer requests within existing file and byte limits, preserving per-batch context and tool coverage, the shared operation deadline, and native non-Python grouping.
- Scope structural relocation suspicion to the accepting milestone while retaining exact relocation detection across the campaign. Recover valid original measurements independently of unsupported files and record unresolved measurements separately from authorized growth.

## [4.6.88] - 2026-12-08

- Reuse the reviewed codegen capsule profile at execution for independently approved pytest selectors of the same original contracts test files and pinned interpreter, without changing existing catalog grants or mounting ordinary venv bin directories.
- Accept exact canonical pip/distlib and uv generator launchers with same-interpreter aliases; retain wheel inventory, RECORD and executable hash checks. Prefer verified guest tools on PATH.

## [4.6.87] - 2026-12-07

- A codegen venv's approved prefix is mounted read-only at its original path inside the capsule, so `bin/*` shebangs and generator/interpreter paths resolve. Its `bin` is prepended to `PATH` for subprocesses; the capsule no longer leaves only `/usr/bin`.
- The mount is ordered after the private `/tmp` tmpfs, with parent directories created for prefixes under `/tmp`. Non-codegen symlink venvs keep the previous isolation; only the approved codegen prefix is exposed.

## [4.6.86] - 2026-12-07

- A null artifact pin recorded at grant creation is re-pinned when the entry's files now match the campaign checkpoint. The grant challenge is unchanged; the same approved entry is reused. Dirty inputs that differ from the checkpoint, and absent inputs outside the entry scope, stay unverified.
- This removes forever-stale artifact pins after later milestones move the checkpoint, without accepting a dirty verifier or oracle.

## [4.6.85] - 2026-12-07

- The witness-test pin check accepts a null pin: a fixture approved as absence (created by this milestone) is not compared against the checkpoint, which predates it. Its bytes are still proven by the candidate run. Existing pins stay exact.

## [4.6.84] - 2026-12-07

- The differential trial freezes every file the milestone declares in its scope except runner configuration (package manifests, lockfiles, pytest hooks and Python package metadata). Compose manifests and other deployment data now get real baseline/candidate bytes; a test cannot silently change the runner.
- The milestone scope is still required, so a check cannot freeze a file the task did not declare.

## [4.6.83] - 2026-12-07

- A target-owned witness test created by the milestone may be untracked on the candidate: its bytes are accepted as the candidate pin when the path is in the milestone scope, and the executed interface run proves them. Untracked fixtures outside that scope, and untouched oracle fixtures, still require the checked-in tracked bytes.

## [4.6.82] - 2026-12-07

- An interface proposal reviewed under a grant that a policy-preserving rebase has since replaced is still attachable: the approval records its own grant and the current grant may be in the lineage or the resolved rebase. This closes the case where `approve_checks` passed but the witness was never attached because the grant changed in the same call.
- Approval members store the approved projection entry for audit and reprojection; rebased witnesses continue to pin fixtures against the current tree.

## [4.6.81] - 2026-12-07

- An interface approval remains valid across a policy-preserving grant rebase: when its recorded grant differs from the current one, the witness is re-derived under the current grant and compared by selector, component and fixture paths; catalog index and executable pins are re-pinned from the current grant instead of rejecting the approval. The approval is no longer silently dropped.
- `catalog.missing` reasons are returned and printed separately by the preflight text, so a dropped interface witness is visible instead of being masked by the component-scope line.

## [4.6.80] - 2026-12-07

- An interface witness may name a pytest fixture that this milestone creates: the fixture is approved as absence when its path is in the milestone scope, and the later projection accepts the created file. Its bytes are proven by the actual run; borrowed or out-of-scope fixtures still require a tracked checkpoint file.
- Tracked deletions are distinguished from new files by the file bytes, not by the presence of a tree row.

## [4.6.79] - 2026-12-07

- The campaign interface review (`campaign-review.mjs::checkedTree`) uses the same origin protected-input rule as the handoff and catalog authority: an approved interpreter identity is re-pinnable and does not block a components review. Oracle bytes stay exact.
- This is the third and last raw protected-input comparison on the path to `interfaceProposal`.

## [4.6.78] - 2026-12-07

- Origin protected-input comparisons in `refactor-bind.mjs::bindInputs` and `campaign-check-catalog.mjs::originalAuthority` skip approved command paths. An approved interpreter is re-pinnable input, not oracle bytes; its current identity is pinned by the live task. Other protected inputs remain exact.
- `Original protected input changed` no longer blocks the T100 interface witness or a later handoff when the origin task recorded an older venv identity.

## [4.6.77] - 2026-12-07

- The milestone handoff (`refactor-bind.mjs::bindInputs`) compares the canonical policy identity of both sides after `baseCampaignPolicy`. A venv runner path or a leftover grant field no longer raises "Campaign engineering policy changed"; the campaign can hand off the next milestone.
- The remaining raw policy equality on the campaign path is gone.

## [4.6.76] - 2026-12-07

- A structural ratchet check carrying an operator-authorized `growthAuthorized` is no longer a blocking failure in `receiptFor`: the receipt status becomes PASS, `acceptVerification` can advance the milestone, and the check remains INCONCLUSIVE with the recorded growth so the decision stays visible in the evidence.
- Unauthorized ratchet failures and every other non-PASS check still block.

## [4.6.75] - 2026-12-07

- The campaign policy identity canonicalizes `argv[0]` (basename; `python`, `python3`, `python3.N` collapse to `python`) for `policyHash`, grant comparison, original authority and policy history. Re-pinning a runner path no longer makes a grant look signed under a different policy.
- A grant whose recorded `policyHash` was path-dependent is detected by `staleGrant` through the canonical identity and retired before delegation, then rebuilt under the current policy. The campaign, results and baseline are preserved.

## [4.6.74] - 2026-12-07

- An approved runner that the current operator policy no longer names is re-pinned to the policy's executable, provided that executable is resolvable. Task checks, approved commands, protected inputs and the executable identity move together; the campaign and its results are preserved.
- The verify preflight attempts this re-pin before protected/benign input classification, so a venv runner replacing the system Python is accepted without an operator question or a protected-input refusal. The re-pin also clears an approval wait.
- Both the setup policy and the task's engineering policy file are candidate sources; an empty setup store no longer hides the file that names the replacement runner.

## [4.6.73] - 2026-12-07

- A production file created by the milestone and absent from the checkpoint is frozen as absence in the baseline trial. The baseline workspace removes it, the candidate writes the new bytes, and the differential proof stays real. A test module still needs an explicit `newTests` declaration, so it cannot be smuggled in as production.

## [4.6.72] - 2026-12-07

- The verify path normalizes the controller's cached task against the campaign grant on disk before `fullCheck`: a `catalogRevision` that no longer matches the current grant (or has no grant) is cleared together with its selection and bound `campaignCatalog` policy checks, and the task is persisted. Resume can no longer fail on an in-memory binding that the disk already dropped.
- The unbind remains in campaign automation; this closes the second lifecycle path.

## [4.6.71] - 2026-12-07

- A task still bound to a withdrawn campaign grant is unbound before any policy comparison: its `catalogRevision`/`catalogSelection` and the bound `campaignGrant`, `campaignBindings` and `campaignCatalog` checks are removed. The current grant is then applied without "Bound campaign catalog selection changed".
- The same unbind runs when the automation retires a stale grant, so a task cannot outlive the grant it selected.

## [4.6.70] - 2026-12-07

- A check bound under an older grant never suppresses its own fresh proposal; `alreadyCovered` ignores `campaignCatalog` entries.
- `staleGrant` rejects a grant that declares an unverified pytest milestone without a catalog check, including grants written by older versions, and the automation retires it before delegating instead of returning a dead review. A base policy check that applies to the milestone counts as coverage (`baseMilestones`).
- The campaign, accepted results and baseline are preserved while the stale grant is replaced.

## [4.6.69] - 2026-12-07

- `baseCampaignPolicy` strips a stale `campaignCatalog` check even when the live task has no `catalogRevision`, and `prepareCatalogGrant` normalizes the observed policy before comparing and hashing it. A check bound under an older grant can no longer block a fresh grant; the campaign, results and baseline are preserved.
- The native scoped-pytest `-o addopts=` reset stays at host execution; the quiet capsule keeps its report-based counts and its own tests, so a duplicate `-q` is neutralized where the summary is parsed without changing capsule output.

## [4.6.68] - 2026-12-07

- A scoped pytest check now executes with an explicit `-o addopts=` reset when the pinned command is `python -m pytest` and no reset is present. The pinned argv, grant identity and inherited checks stay unchanged; the receipt records the executed argv under `coverage.executedArgv`. A duplicate `-q` from pytest.ini can no longer hide the summary, and the differential trial capsule gets the same reset.
- A single `. SLOC` failure authorizes the recorded growth even when other rows are `INCONCLUSIVE` (for example shell functions without line data); per-file, function and dependency failures still deny it.

## [4.6.67] - 2026-12-07

- The native requalification review now authorizes the verifier inputs observed at review time. An updated plugin or environment no longer turns the challenge from an older refusal into a false "stale" rejection; `requalify` receives the fresh digest and the native answer still guards the operation.

## [4.6.66] - 2026-12-07

- A changed analyzer identity (ruff, semgrep, a language server) is re-pinned automatically and the checks rerun. No native consent question is raised; the fresh gate is the evidence. Protected inputs, approved commands, the verifier core and policy files still pause.
- The requalification action uses the same analyzer-only rule, so a stale analyzer refusal no longer requires an operator answer.
- The workflow skill treats a newer host runtime mismatch as a planned compatibility milestone (`replan`) instead of recreating an older interpreter or downgrading dependencies.

## [4.6.65] - 2026-12-07

- A base campaign policy never contains `campaignGrant` or `campaignBindings`, even when a stale pair was left after a rebase or delegation. The origin-policy fallback and the live-attempt rebase strip them too, so the policy digest cannot stop matching the catalog revision.

## [4.6.64] - 2026-12-07

- A workflow YAML declared by the milestone can be frozen in a differential pytest trial, alongside source files, shell scripts, Dockerfile and contract YAML.
- The native `ratchet` argument is consumed by verify. A digest over the exact violations and measured SLOC authorizes a project-total-only SLOC rise: the structural check becomes `INCONCLUSIVE` with `growthAuthorized` instead of `FAIL`. Per-file, function and dependency regressions are never authorized.
- The structural check reports the ratchet digest in its reason so the operator can pass it back.
- A live-attempt rebase now writes the task's `baseline.json` and re-seals its `checkpoint-bytes` manifest to the new checkpoint, removing the follow-up "baseline receipt changed" and "checkpoint bytes unavailable" repairs.

## [4.6.63] - 2026-12-07

- A missing approved executable is detected against the live observation, not the pinned snapshot, so the operator-approved setup can actually re-pin the live task.
- The protected-input re-pin also resolves an existing `AWAITING_APPROVAL`/`AWAITING_RESTART` wait when an authorized setup provides the replacement interpreter; the pending refusal is cleared.
- `approve_setup` performs the re-pin when the setup is already authorized, not only on a fresh approval.

## [4.6.62] - 2026-12-07

- A missing approved interpreter is re-pinned from a freshly authorized setup: the check's argv and scope stay the same, only the live task's policy, approved command and pinned input identity change. Oracle files and other protected inputs stay frozen; failures still return a requalification challenge.
- `approve_setup` for an active milestone re-pins the live task immediately; if the setup does not provide a usable interpreter, it reports that the operator policy must be restored.
- A plan-only rebase moves the checkpoint without changing tested bytes. Pytest trials accept the previous checkpoint bundle when its tree differs only in the registered plan, so checkpoint-byte recovery no longer blocks verification.

## [4.6.61] - 2026-12-07

- A native `replan`/`plan_checks` call whose tool context carries no session id can revise an attempt whose recorded owner is dead; the restarted session is adopted on the next prompt, when classification runs with a session.
- Only a recorded process that is no longer alive is orphaned. A parked reservation (`owner: null`) still requires its owning session, so a foreign session cannot resume it.
- The replan and check-review handoffs are skipped when the tool context has no session; the next prompt performs the handoff.

## [4.6.60] - 2026-12-07

- A reservation whose recorded process is dead is taken over by the current OMP session, even though a restart assigns a new session id: `replan`, activation and reservation recovery update the reservation session/owner and the campaign selection.
- A reservation whose owner is still alive keeps refusing a different session. The live attempt's identity, candidate bytes and rebase semantics are unchanged.

## [4.6.59] - 2026-12-07

- `replan` from a diverged campaign with a live attempt now reaches the plan revision instead of refusing on the reservation.
- A revision rebases the live attempt onto a plan-only checkpoint: its candidate bytes stay in the worktree as the unverified change, while the task keeps its identity and is rebound to the revised step, plan hash, revision and baseline. The reservation stays live; checks are rebound with `plan_checks`.
- The old and the revised Files scope own the live attempt's bytes; any other changed path is reported as unrelated. A revision that changes the live milestone's dependencies or removes it requires a deferral first.
- A grant may pin a candidate input that its milestone declares in its own Files scope.

## [4.6.58] - 2026-12-07

- Reconcile separates content changes from index-only changes: an operator commit advances the checkpoint, while leftover candidate bytes are restored from the verified checkpoint.
- After a restore the resulting tree becomes the checkpoint, so index identities cannot keep the campaign diverged. A remaining registered-plan edit is preserved and the next action points at `replan`.

## [4.6.57] - 2026-12-07

- A released campaign can restore its unverified paths from the verified checkpoint: tracked bytes come from `git show HEAD:` only after their sha256 matches the checkpoint, files absent from the checkpoint are deleted, and the registered plan edit is preserved for an explicit `replan`. If any byte is unrecoverable the action refuses without touching a single file.
- A plan whose step declarations are unchanged but whose text differs is registered as a new revision instead of being reported as already current.

## [4.6.56] - 2026-12-06

- A deferred semantic (LSP) refusal is matched by its output text when `reason` is null, including the truncated prefix stored at deferral, so the milestone can be retried.
- An `omp:lsp` failure is retryable with no recorded inputs even though it has no `executed` flag. A removed or changed analyzer still keeps its original rules.
- A deferred attempt stays authoritative across a policy-preserving grant rebase through `grantLineage`/`grantRebaseResolved`, so a check-catalog rebuild no longer strands its retry.

## [4.6.55] - 2026-12-06

- A test revision may rewrite a top-level `test_*` function under its own name when the same file also adds a new test definition, the signature and safe decorators are unchanged, and the rest of the file is AST-identical. Class bodies and nested definitions remain additions-only.
- The rewritten test must fail on the baseline and pass on the candidate. A weakened assertion that already passed at baseline is rejected, and its assertion span is part of the differential evidence.

## [4.6.54] - 2026-12-06

- A `Dockerfile` that the check and the active milestone both name in `Files:` can be restored in a differential trial, so a scoped container manifest change gets the same red-baseline/green-candidate proof as source files.
- Other manifests, runner hooks and configuration (`package.json`, `pytest.ini`, `conftest.py`, any other path) stay refused: baseline substitution cannot reconfigure the pytest runner.

## [4.6.53] - 2026-12-06

- A grant lineage broken by an earlier plugin version is rebuilt from the interface approvals themselves: each approval names the grant it was reviewed under, and that grant is adopted only for the same campaign, root, baseline and recorded artifact policy.
- A component witness that maps already granted checks to consumers attaches without a permission question. A new command, executable or scope still requires the native approval.

## [4.6.52] - 2026-12-06

- `begin <id>` now re-arms a deferred milestone as a fresh attempt with no operator plan edit. Dependencies must be accepted, the registered plan must be current, and the preflight must pass; the refusal stays in the blocker record as history.
- In a waiting campaign the owner may `edit`/`write` only the registered plan file, so `replan` can validate and register an amended declaration. Any other checkout write stays blocked, and a plan-only divergence points the next action at `replan`.
- The scratch guard reaps short-lived evaluator descendants instead of failing a passing check; a descendant that cannot be reaped still raises.

## [4.6.51] - 2026-12-06

- A newly installed analyzer that was pinned as unavailable is recorded as an input revision instead of blocking verification. Every tool present at baseline must still be byte-identical; a removed or changed analyzer still requires requalification.
- Interface approvals issued under the grant that a policy-preserving rebase replaced stay valid through `grantLineage` (and the recorded `grantRebaseResolved.previous`). A new delegation of different commands or scope clears the lineage.

## [4.6.50] - 2026-12-06

- A rebuilt grant reattaches every named-invariant binding whose milestone declaration did not move, with a recomputed binding hash. A revision can no longer silently drop registered invariant evidence.

## [4.6.49] - 2026-12-06

- A plan revision retires a check grant whose declarations no longer describe an unverified milestone. The retired grant is rebuilt from the same pinned policy and the revision checkpoint, then attached automatically because the revision itself was owner-approved; accepted receipts and bindings are untouched.
- `plan_checks` and `approve_checks` heal a stale grant left by an earlier revision instead of returning `ALREADY DELEGATED` or the declaration mismatch forever. A `depends`-only revision keeps the grant.

## [4.6.48] - 2026-12-05

- A waiting campaign reaches `replan` and `reconcile` instead of the status banner, while a reserved milestone keeps its technical-revision path.
- An interrupted revision write heals from the `plans/N.json` chain only when every parent hash, the plan hash and the checkpoint bytes verify; the next revision number comes from the saved snapshots, so no record is overwritten.
- A deferred milestone whose declared step changed in a revision is requeued under the corrected step; a cancelled milestone stays cancelled.

## [4.6.47] - 2026-12-05

- The waiting-campaign route for `replan` and `reconcile` applies only when no task is bound. A reserved milestone keeps its technical-revision path, where the revised plan text is validated against the live attempt instead of being read back from the registered file.

## [4.6.46] - 2026-12-05

- A waiting campaign reaches `replan` and `reconcile` instead of the status banner: both native actions now run before the missing-task check, so a campaign whose state pointer is stale can be recovered from the owning session.
- An interrupted revision write is healed from the `plans/N.json` chain: parent hashes, the plan hash and the checkpoint bytes must all verify before the state pointer advances, and a deferred milestone whose declaration changed is requeued.
- The next revision number is taken from the highest saved snapshot, so an existing `plans/N.json` is never overwritten by a stale state pointer.

## [4.6.45] - 2026-12-05

- A plan revision requeues only a deferred milestone under its corrected declaration and clears that stale refusal. A cancelled milestone keeps the explicit owner start, so an operator cancellation is never silently revived.

## [4.6.44] - 2026-12-05

- A waiting campaign accepts the native recovery actions `replan` and `reconcile`; read-only inspection, `todo`, `setup`, `plan_checks`, `approve_checks`, `bind_invariant` and `retry` keep working, while mutating shell/file tools stay blocked.
- A plan revision that changes an unverified milestone's declaration requeues it under the new step and clears its stale refusal, so the next handoff binds the corrected check instead of waiting on a decision that no longer describes the plan.
- A checkout review conflict also allows `replan` and `reconcile`, which is where the native recovery starts.

## [4.6.43] - 2026-12-05

- A plan revision is allowed while a milestone is reserved: the owning session releases its own live attempt, the milestone returns to READY, and the next handoff binds the corrected step. The retired attempt keeps its evidence and can never verify into the new revision. A foreign session is refused.

## [4.6.42] - 2026-12-05

- Protected and catalog input pins are compared by project-relative path, so a milestone whose `Files:` scope declares the oracle it edits is recognized instead of refused with "approved input changed" or "Protected verification input changed". Absolute verifier pins, relative plan scopes and paths outside the checkout are all normalized; anything undeclared stays strict.

## [4.6.41] - 2026-12-05

- `deadlion_verify action=replan` works while the campaign waits without a milestone: the agent edits the registered plan and the native action validates the revision, including `Retires:`.
- `deadlion_verify action=reconcile` re-registers a checkout whose diff touches no tested bytes, so a diverged working tree has a native recovery step instead of an operator command.
- Diverged plan and checkout states name those native actions in their message.

## [4.6.40] - 2026-12-05

- A milestone may change the oracle bytes its own `Files:` scope declares: the input pin records the revision and the frozen regression proof judges the candidate test against the pinned production bytes. Any other protected input still refuses.
- An input-pause receipt (`UNAVAILABLE` with the protected-input reason) now authenticates its own attempt, so the campaign can retry it instead of leaving it unreachable forever.
- A pytest run that exits before a phase report with "no selected pytest nodes" is retried when every recorded input is an explicit target of the executed selector, including full node identities; the fresh gate re-runs the same command and never transfers the old result.

## [4.6.39] - 2026-12-05

- A refusal caused by changed runtime verification inputs now admits a fresh attempt, which surfaces the native requalification question instead of leaving the campaign in a silent WAITING with no action.
- A deferred campaign names the exact next native step: `approve_setup` for a missing host tool, `requalify` for changed runtime inputs, and a `Retires:` replan when a protected oracle change makes the milestone impossible.

## [4.6.38] - 2026-12-05

- A deferred milestone is retried against the revision that actually declared its attempt, not only plan revision 1, so work added by any later replan is no longer permanently stuck.
- A dead prerequisite can be retired by a replacement revision: an added stage names it in `Retires:`, must cover its scope and inherit its dependencies, and every dependent edge moves atomically; an accepted milestone can never be retired. Replanning is also allowed from WAITING, so a campaign whose only remaining milestone is dead can still be repaired.
- A non-empty pytest report that selected no tests is retried as a fresh attempt instead of being refused by its reason text; the new gate still re-runs everything and no old PASS is transferred.

## [4.6.37] - 2026-12-05

- A milestone the controller once refused as unchanged resumes on its own after any later accepted work: the fresh attempt starts from the verified checkpoint, the old receipt is never credited, and the same checkpoint is retried at most once. A replanned technical substep qualifies through its approved grant declaration instead of a missing line in plan revision 1.
- A preserved candidate is re-applied only when its manifest names the refused attempt and the current checkpoint; the resumed journal skips rows it already restored, and an ignored or private file that the snapshot cannot see blocks the replay before it replaces unverified bytes.
- An explicit pytest file already frozen by an accepted prerequisite is accepted as a trial and final input instead of a missing module, so a new regression can be qualified without editing the original oracle.
- Milestone handoff after a recovered candidate tells the agent to verify the reapplied bytes rather than to treat them as a verdict.
- Diagnostics evidence binds to the inspected file's bytes, so a cold language server's previous answer cannot block verification; the agent re-runs diagnostics as instructed and the live recovery scenario follows that loop.

## [4.6.36] - 2026-12-04

- A JSON-only module-boundary repair can inherit its parent’s pinned pytest suite and strict `boundaries` gate. The controller checks each module cap independently before accepting the change: lowering one cap cannot offset a rise in another. The parent still needs fresh verification.

## [4.6.35] - 2026-12-04

- Native OMP planning and approved-plan execution no longer start an unselected Deadlion campaign. An agent starting a managed campaign can register scoped offline tests, bind an existing component test and refresh a blocked preflight without asking the user to type commands. New host-side verifier permissions use a native OMP question.
- A verified prerequisite repair makes its parent ready in plan order. When no work is otherwise eligible, an owning campaign can retry a deferred milestone without an operator command.
- Named pytest invariants run on the exact selected node, with or without pytest-xdist installed. They do not inherit parallel workers from project defaults. Deliberately distributed suites still require structured worker results, not console output.
- CI scans every supported source file even when the repository exceeds one Python analysis batch. Statically connected modules stay together; an oversized connected group is reported rather than skipped.

## [4.6.34] - 2026-12-04

- Isolated pytest can run the real DTO generator and Ruff for a delegated contracts check without exposing the host environment. An owner can continue a nested test-only repair with the original pytest and contracts commands; the parent still needs fresh evidence.

## [4.6.33] - 2026-12-04

- A delegated campaign can schedule a test-only repair of a deferred codegen milestone without a new operator command when the recorded refusal and the original pytest and contracts checks match. A preview no longer reports an ungranted prerequisite as already delegated.
- Starting a milestone no longer measures functions outside its scope. Slow request preparation keeps the original OMP prompt and holds edits until the controller has returned the campaign decision.
- Repeated verifier inventories reuse the observed OMP version while the executable is unchanged. Replacing OMP triggers a fresh version probe; verifier inputs are still checked on every inventory.

## [4.6.32] - 2026-12-04

- Delegated campaigns can schedule a narrower technical prerequisite using its failed parent’s unchanged native checks without waiting for another operator digest. A verified prerequisite that repairs a deferred milestone’s input can requeue that milestone for fresh verification. Python docstrings no longer impose heuristic invariants by themselves.

## [4.6.31] - 2026-12-03

- Waiting campaigns can preview a batch of prerequisite checks copied from their original parents and component tests for one shared interface. The owner approves the exact selection in the same campaign; every selected check must run. Pytest modules under `tests/contracts/` no longer need cross-component evidence just because of the directory name.

## [4.6.30] - 2026-12-03

- A delegated Python milestone can prove a planned new test module against the frozen checkpoint and the candidate, without treating it as an existing independent test. Pool `max_overflow` configuration no longer creates a loss-handling obligation by itself.

## [4.6.29] - 2026-12-03

- A waiting campaign allows the main agent to update its todos without accepting a milestone. The invariant detector ignores comments in successfully analyzed Python, and preflight distinguishes a missing test from a check outside the campaign’s grant.

## [4.6.28] - 2026-12-03

- Waiting campaigns expose `deadlion_verify` directly to the agent. They can register an exact parameterized pytest case without enabling shell access; registering a binding does not mark the invariant passed.

## [4.6.27] - 2026-12-03

- Delegated campaigns can resume the same milestone without manual requalification when only the controller’s Python changes to a verified system interpreter. The controller measures Lizard, preserves the original baseline and test runner, and requires fresh evidence; changed oracles and policies are not automatically approved.

## [4.6.26] - 2026-12-03

- When the editor cannot resolve imports for a delegated Python milestone, Deadlion can rerun native Pyright with that milestone’s pinned pytest interpreter. The gate records the editor result and the new diagnostics; genuine type errors, missing packages and other required servers still block acceptance.

## [4.6.25] - 2026-12-03

- Delegated `python -m pytest` checks count executed test phases even when repeated `-q` suppresses the summary. A failing test sends the agent back to the active milestone to repair and verify, without an operator changing `PYTEST_ADDOPTS`.
- Late worker instructions cannot revive retired attempts. An autonomous pending operation remains visible in status without issuing repeated operator warnings.
- The structural ratchet can use an operator-installed user-site Lizard without exposing the verifier to the checkout's Python imports. For older baselines captured without Lizard, it measures affected functions on hash-checked original bytes and records the recovery in the new check. Missing evidence does not count as zero debt.

## [4.6.24] - 2026-12-03

- Delegated pytest milestones can add regressions to an existing test file without an operator approving the edited tests. The gate checks the original suite and records which new assertion fails on the checkpoint and passes on the candidate, without resetting the shared checkout.
- Large registered plans can accept bounded prerequisite additions without truncating existing milestones.
- A pending verification in an autonomous OMP campaign now resumes the owning session when its worker finishes. An uncollected refusal from a previous verifier can trigger one fresh check of the same candidate after an upgrade.

## [4.6.23] - 2026-12-03

- Resuming a campaign no longer requires the new OMP process to inherit `DL_ENGINEERING_POLICY`. Milestones reuse the original file and verify its hash; a missing, modified or explicitly substituted file still blocks handoff.

## [4.6.22] - 2026-12-03

- Owned milestones recover from progress notes and checkbox edits in the registered plan without reverting the candidate. The notes are archived and the gate must rerun.
- `/deadlion refactor run --plan-checks` delegates supported verification commands for the registered campaign in one operation. The agent can bind a named baseline pytest test to an outstanding invariant, run it, repair failures and continue without a new task or per-stage approvals.
- A pinned `autonomousPlanChecks` policy for a specific checkout and plan lets the agent start the campaign and bind native tests without an operator command.

## [4.6.21] - 2026-12-03

- OMP resumes the owning campaign after a deferred attempt. A waiting campaign preserves the checkpoint and reports the blocker instead of reopening the cancelled task.
- An operator can restart a cancelled milestone with `refactor begin` after preflight; autonomous selection still excludes it.
- Verifier changes that require operator consent now pause repair. Status and doctor distinguish the loaded integration, installation on disk and pinned inputs.
- Setup displays a reviewable command and scope proposal. Campaign preflight identifies missing checks before edits, and verification results distinguish baseline, unchanged and changed-scope receipts.
- The controller collects owned verification operations at stop. Use `/deadlion operation status|collect|cancel <id>` without granting shell access.
- Reopening the same OMP session no longer reruns a qualified benchmark just because the supervisor's reply file changed. Workload inputs and the measured environment remain bound to the receipt.
- When the time budget aborts a headless prompt, `dl-omp` returns the recorded task ID and refusal so the operator can adjust the budget and resume the same baseline.
- `dl-evolve --pause-after` protects the logged candidate immediately: a subsequent tool call cannot edit it while the RPC supervisor is stopping OMP.
- Growth review now checks additional Python, Rust and native-language recursion and allocation shapes. Bounded-workload exceptions require executed tests at the cap and cap+1. See the fixed [native](plugins/deadlion/skills/performance/references/native-growth-matrix.md) and [Python/Rust](plugins/deadlion/skills/performance/references/python-rust-growth.md) controls for supported cases and limits.

## [4.6.20] - 2026-12-02

This cumulative release includes all changes described in the 4.6.19 section below. Version 4.6.19 was prepared but not published; no separate installation is required.

### Mathematical complexity and state-space analysis

- Add conditional finite-state proofs for explicitly bound standard unbounded Python memoization with up to four nonnegative integer key dimensions and strictly decreasing state transitions. Do not accept a decorator alone, ambiguous bindings, finite LRU eviction or unsupported cache effects as evidence.
- Report stack-frame and cache-entry upper bounds for supported models; detect explicit exponential sequence allocation and materialized combinatorial enumeration. Require work and peak-memory evidence for bounded storage-risk exceptions.
- Extend native structural witnesses for Rust recursion and permutations, C++ permutation loops, JavaScript/TypeScript powers and arrays, Go slices and Kotlin bit-mask loops. Report unresolved call-graph coverage explicitly.
- Add operator-approved multi-axis full-grid review, per-distribution absolute and growth limits, and independently executed named input-boundary invariants. Add verbose pytest invariant evidence; quiet counts alone cannot establish named test results.
- Add the proposal-only `dl-scale-plan` command for constructing bounded experiment grids. It does not approve or execute a workload.

### Verification and release

- Recover a cold or busy non-Rust native LSP diagnostic request with one bounded retry under the original cancellation and verification deadline. Concrete diagnostics are never retried away; exhaustion remains inconclusive.
- Independent 36-case holdout across nine language extensions and synthetic detector resource observations; previous verified corpus had zero false positives or negatives on these fixtures, not a universal accuracy claim.
- Preserve all existing functional, invariant, semantic and performance obligations. Conditional models do not prove arbitrary programs, Python integer byte complexity, whole-process cache lifetime or arbitrary future OMP APIs.
- Publish as the final dependency-gated job of the exact main CI, rather than a separate completion event that can refer to an older revision. Explicit main workflow dispatch runs the same full matrix and performance contracts if a push trigger is lost. Keep run-ID recovery with GitHub API evidence. Require matching version manifests and release notes, current main, and post-publication tag verification. Never move or replace an existing release tag.
- Prepare the user systemd CPU, memory and PID controllers on disposable CI runners and verify actual CPU/memory/swap/PID limits. Missing nested isolation or delegated limits now fails the required live Evolution/Autoresearch jobs rather than silently skipping their harnesses. Recover a cold user manager using a bounded setup retry and explicit runtime-directory/bus readiness; log systemd diagnostics on failure without retrying or bypassing the actual isolation assertions.

Includes #57, #60 and #61, with fixes for #58 and #59. The exact #61 head passed 57/57 CI jobs and five additional PR checks; its core test job passed 372 Python tests, 49 AST cases and 138 Node tests, with two skips. Publication requires a new successful full CI for the exact release commit. Broader unresolved analysis scope remains tracked in #56.

## [4.6.19] - 2026-12-02

### Algorithmic verification

- Add bounded Python parameter-flow call-graph analysis, including resolved inter-file imports, aliases and mutual recursion, and mandatory structural witnesses in Rust, C/C++, Go, Java/Kotlin and JavaScript/TypeScript.
- Extract and solve restricted symbolic Python work recurrences, including additive, divide-and-conquer, factorial and quasipolynomial models. Mixed shrinking recurrences require investigation; unsupported models are reported explicitly. Operator-selected strict Python paths require complete bounded context and supported direct-recursion models.
- Keep functional and invariant evidence independent of complexity conclusions. Conditional unit-cost models are not universal complexity, memory or bit-cost proofs. Remaining broader analysis is tracked in #56.

### Campaign scheduling and benchmark recovery

- Fix #58: initially approved functional/invariant checks may declare `eligibleFrom` for their first campaign milestone. Validate eligibility and dependencies before implementation, defer later checks during earlier stages, and require the complete approved suite at final acceptance. Preserve functional coverage requirements and unscheduled policy behavior.
- Fix #59: report missing benchmark baseline/candidate inputs as structured preparation failures, with no fabricated performance regression or timing samples. Preserve the approved artifact/contract path, oracle and actual measured regression checks; never execute unapproved build metadata.

### oh-my-pi compatibility

- Detect required native APIs rather than allowlisting OMP versions; require fresh, workspace-bound Rust diagnostics and invalidate stale semantic evidence on host upgrades without changing the mission baseline or historical receipts.
- Discover and pin the latest official stable oh-my-pi release and SHA-256 asset digest automatically. Run all live scenarios against it and retain historical regression controls. Daily scheduled CI checks compatibility without a manual version update.

Includes PRs #57 and #60. The combined PR and branch each passed 57/57 CI jobs, including all 12 live oh-my-pi 19.4.1 scenarios; approved performance evidence passed independently. Publication still requires CI of the exact release commit.

## [4.6.18] - 2026-12-02

### Mandatory algorithmic complexity review

- Route detected exponential and combinatorial growth risks to a blocking algorithmic verification obligation, independent of passing functional tests.
- Detect Python additive branching recursion, loop-amplified recursion, coupled dimensions, consumed exponential ranges and selected combinatorial iterators across fast, deep, cache and Ruff-unavailable analysis paths.
- Detect direct Rust branching recursion and exponential bit-mask or integer-power loop bounds; require the structural analyzer for changed Rust sources.
- Require exact operator-reviewed bounded-workload evidence, including a complete independent confirmation sweep, absolute work ceiling and growth limit. A finite measurement is not proof of asymptotic complexity or enforcement of a deployment input cap.
- Recover by replacing the expensive algorithm or obtaining explicit approved evidence, without bypassing the normal functional and invariant gates.

Includes [PR #55](https://github.com/VolkovIlia/deadlion-studio/pull/55). The PR and merged main CI each passed 44/44 jobs. Release publication requires CI of the exact release commit. Broader interprocedural and multi-language witnesses are tracked separately in #56/#57 and are not included in this release.

## [4.6.17] - 2026-12-02

### Verification and recovery

- Keep the native OMP chat editor available on unreviewed checkout movement; allow conversation and read-only inspection without authorizing edits, shell execution, verification or delegation.
- Require explicit operator review of the exact current revision and branch before resuming the original mission, preserving the original baseline and historical receipts. Late-contract recovery tests verify refusal before review and continued verification afterward.
- Bind native Rust diagnostic freshness to the canonical workspace, document version, loaded crate, server-side document text and complete diagnostic pull. Unsupported or stale observations remain inconclusive.
- Drain owned verifier descendants, including detached process groups and registered native systemd services; retain unproven leases conservatively rather than deleting potentially active data.
- Preserve EDQUOT and ENOSPC diagnostics and allow recovery on the same mission after storage becomes available.

- Retry a failed or empty native LSP hover once within the remaining analysis budget; preserve cancellation and explicitly report unavailable semantic enrichment.
- Reuse the hosted Rust toolchain for live stability and long-campaign checks, avoiding duplicate apt Rust downloads; bound network waits without skipping any test.

Includes [PR #51](https://github.com/VolkovIlia/deadlion-studio/pull/51), [PR #53](https://github.com/VolkovIlia/deadlion-studio/pull/53) and [PR #54](https://github.com/VolkovIlia/deadlion-studio/pull/54). Publication is gated on successful CI for the exact release commit. The original PianoSteno worktree itself has not been reverified by these synthetic integration fixtures.

## [4.6.16] - 2026-12-01

### Verification and recovery

- Recover durably sealed verification results across OMP restarts; revalidate receipts against the original mission, source, policy and verifier inputs. Interrupted or cancelled work is not a completed measurement.
- Route approved many-sample contracts through the long-operation path; retain independently validated performance measurements across unrelated artifact repairs.
- Journal checkpoint restoration and candidate reintegration; preserve exact bytes, file modes and index state, and refuse conflicting changes.
- Reap owned scratch and abandoned allocation staging; preserve EDQUOT and ENOSPC diagnostics with archive failure stages.
- Preserve verified commit ancestry and legacy mission baselines during configuration repairs and verifier upgrades.
- Support operator-approved additive artifact checks in standalone tasks and campaigns, preserving earlier receipts and requiring cumulative verification under the revised policy.

### Algorithmic and semantic evidence

- Extend bounded Rust call-path analysis and require scoped executable growth evidence across relevant distributions.
- Add native Rust regression fixtures for five stateful and loss-sensitive invariants.
- Bind completed scaling evidence to immutable inputs and separate finite measured growth from mathematical claims.
- Select approved performance contracts by reviewed dependency scope; verify acceptance metadata independently.
- Keep summary-only Rust LSP diagnostics inconclusive; permit an explicit scoped Cargo compiler substitute without claiming LSP freshness.

Includes [PR #48](https://github.com/VolkovIlia/deadlion-studio/pull/48), [PR #49](https://github.com/VolkovIlia/deadlion-studio/pull/49) and [PR #50](https://github.com/VolkovIlia/deadlion-studio/pull/50).

Validation: PR #49 passed both full CI matrices (42 successful jobs each); several intermediate PR #50 revisions also passed. Publication is gated on CI for this release commit. Skipped isolation tests are not executed evidence. The original local PianoSteno mission and native clean Rust LSP freshness remain unverified; remaining issue acceptance criteria are not automatically closed.

## [4.6.15] - 2026-12-01

- Consolidate verification recovery: retain unfinished missions on unexpected checkout movement, collect session-owned long checks through the public tool, and manage verifier-owned scratch separately from project files.
- Preserve the first baseline receipt filename and immutable later measurements; distinguish newly available reviewed executables from changed protected oracles.
- Add reviewed artifact checks without replacing a standalone task baseline; keep preserved candidate restoration guarded by explicit checkout ownership and fresh verification.
- Bind algorithmic evidence to the frozen contract, file scope and verified growth criteria. Exercise the public operation API and OMP 19.4.0 in CI.

- Preserve infrastructure diagnostics (including EDQUOT and ENOSPC) even when a nested verifier cannot emit valid JSON; reject contradictory success verdicts and nonzero exits.
- Keep completed verification collectible across local OMP tool-call cancellation; prevent cancelled missions and foreign operation identifiers from accepting or invalidating unrelated evidence.
- Update CI checkout and artifact upload actions and include the field quota regression in the test suite.

Validation: the post-merge implementation passed the main CI matrix; eight nested-isolation scenarios were reported as unsupported/skipped. The original PianoSteno field replay and remaining issue acceptance criteria are not claimed complete.

## [4.6.14] - 2026-12-01

- Report a plugin update that replaced the installed verifier directory as a restart requirement instead of an unreadable Python script error, so the same task continues after `omp --resume`.

## [4.6.13] - 2026-12-01

- Support APCA `Lc` contrast directives in `dl-contrast` next to WCAG ratios, publish the APCA reference and require Lc 60 for text pairs in the design and verification targets.
- Make `ui-verify` emulate the dark media query and skip invisible text in the APCA scan.

## [4.6.12] - 2026-12-01

- Keep an existing task valid across OMP upgrades: the runtime version and binary are no longer pinned verification inputs, lifecycle enforcement is decided by the detected APIs instead of a version allowlist, and receipts, donor reuse and campaign comparison bind analyzers, oracles and the Deadlion Core only. Tasks persisted with the old pin continue without requalification, and `tests/omp_runtime_upgrade_smoke.py` reproduces an upgrade through real OMP.
- Start a fresh task with its own baseline when a new prompt finds the checkout moved since the recorded base (pull, rebase or branch switch) and the delta contains paths the task did not commit; the superseded task, its baseline and every receipt stay byte-identical, and `/deadlion new` is no longer required. `tests/omp_moved_checkout_smoke.py` reproduces the move through real OMP.

## [4.6.11] - 2026-12-01

- Capture exact candidate bytes (text, binary, modes, symlinks, deletions) at milestone bind and restore the verified checkpoint from that bundle instead of the Git index; a corrupt or foreign bundle fails closed, and `refactor apply`/`retry` re-verify the preserved candidate. [Issue #31](https://github.com/VolkovIlia/deadlion-studio/issues/31) [Issue #32](https://github.com/VolkovIlia/deadlion-studio/issues/32) [Issue #10](https://github.com/VolkovIlia/deadlion-studio/issues/10)
- Record unavailable verification tools as a deferred milestone's blocker identity and reactivate it when that tool appears, without treating unrelated tool changes as progress. [Issue #9](https://github.com/VolkovIlia/deadlion-studio/issues/9)
- Discharge an algorithmic finding only by a measured `algorithmic` check whose producer returned a verified measurement, and add a bounded cross-function Rust rebuild analysis to `dl-analyze`. [Issue #14](https://github.com/VolkovIlia/deadlion-studio/issues/14) [Issue #15](https://github.com/VolkovIlia/deadlion-studio/issues/15)
- Classify state-machine, queue-occupancy, loss and persistence obligations across changed Rust files instead of one file at a time. [Issue #16](https://github.com/VolkovIlia/deadlion-studio/issues/16)
- Require an operator `/deadlion requalify <challenge>` for reviewed core or tool changes, refuse protected oracle changes, and repair LSP configuration without a new task. [Issue #33](https://github.com/VolkovIlia/deadlion-studio/issues/33)
- Adopt a contract that arrives after implementation edits by freezing it at a reviewed revision, approving it with an operator challenge, and measuring the approved baseline at the original revision. [Issue #35](https://github.com/VolkovIlia/deadlion-studio/issues/35)
- Keep an interrupted long verification resumable: the tool reports `INTERRUPTED` instead of a verdict, and an approved operation can be started, polled, collected or cancelled. [Issue #36](https://github.com/VolkovIlia/deadlion-studio/issues/36)
- Certify a Research claim only from a held-out scaling sweep over its own dimensions; fixed-size runs and missing derivations stay `NOT VERIFIED`. [Issue #38](https://github.com/VolkovIlia/deadlion-studio/issues/38)
- Bind algorithmic findings and stateful invariants per risk and obligation, and record the typed verification scope (changed, baseline or unchanged checkout) on every receipt. [Issue #14](https://github.com/VolkovIlia/deadlion-studio/issues/14) [Issue #16](https://github.com/VolkovIlia/deadlion-studio/issues/16) [Issue #37](https://github.com/VolkovIlia/deadlion-studio/issues/37)
- Detect Rust rebuild helpers with suffixes such as `recompute_score`, and re-evaluate deferred stages when the campaign is run. [Issue #15](https://github.com/VolkovIlia/deadlion-studio/issues/15) [Issue #9](https://github.com/VolkovIlia/deadlion-studio/issues/9)
- Accept a clean Rust diagnostics result only for the validated OMP 19.3.0 single-file contract; client readiness no longer synthesizes complete diagnostics. [Issue #34](https://github.com/VolkovIlia/deadlion-studio/issues/34)

## [4.6.10] - 2026-11-30

- Preserve a failed milestone candidate outside the verified checkpoint and restore only in-scope paths so independent milestones continue; ambiguous ownership fails safely with a resumable blocker, and `refactor reintegrate` reports scope and conflicts without applying. [Issue #10](https://github.com/VolkovIlia/deadlion-studio/issues/10)
- Reconsider a deferred milestone when a recorded capability, configuration, tool or dependency input changes, not only a missing file. [Issue #9](https://github.com/VolkovIlia/deadlion-studio/issues/9)
- Detect Rust callbacks that rebuild a growing collection, clone and rewrite whole text, or recompute the whole objective per trial, and classify the quadratic and incremental variants with the existing scaling analyzer. [Issue #15](https://github.com/VolkovIlia/deadlion-studio/issues/15)
- Escalate a Standard task to performance evidence when `dl-analyze` reports a confirmed algorithmic finding with a growth dimension; heuristic findings surface as a warning and route to `dl-perf scale` or an explicit scoped limitation. [Issue #14](https://github.com/VolkovIlia/deadlion-studio/issues/14)
- Require targeted invariant evidence for stateful or loss-sensitive changes (state machines, queue occupancy, persistence continuity); positive-only tests cannot clear the requirement, and `type: "invariant"` plan checks bind observed invariant names. [Issue #16](https://github.com/VolkovIlia/deadlion-studio/issues/16)
- Reconsider deferred stages when a missing check input in a project subdirectory changes at a verified checkpoint.
- Require matching Cargo targets and unambiguous test identities when composing ignored-test audits.
- Label approved functional scopes as operator attestations, and prevent direct Rust library test suites from certifying non-Rust artifacts solely through their declared scope.
- Require separately approved exact-path artifact checks for verification metadata, recording the checked requirement, command and result in receipts.
- Compose approved Rust test runs with intentionally ignored test identities only when a matching ignored-test audit passes; unexpected skips and missing audits remain unverified.
- Report campaign code verification separately from external hardware or human acceptance, which remains `NOT_RUN` and is never inferred from code checks.
- Analyze opaque edits against the original snapshot in projects without a Git commit, including after the first commit.
- Start campaigns from unchanged unborn Git snapshots without inventing a comparative revision.

- Use bounded native OMP stop-hook refusals for recovery and milestone advancement. Track dispatched strategies separately from selections, and deliver an unused alternative after a repeated non-LSP failure.
- Continue productive corrections without consuming OMP's advisory allowance; stop after eight dispatched corrections without verified progress and retain a resumable incomplete result.
- Identify changed verification input paths and tools when a pinned environment no longer matches, without accepting the changed inputs.
- Reconsider deferred milestones when a verified independent stage changes a missing project-relative input identified by the failed check.

## [4.6.9] - 2026-11-29

- Accept lifecycle capability evidence from the active OMP runtime instead of blocking unknown OMP versions on a static version allowlist. Other compatibility capabilities remain unverified unless independently tested. [Issue #5](https://github.com/VolkovIlia/deadlion-studio/issues/5)
- Accept `plan` as a campaign plan path alias, retain `path`, and report missing milestone fields by name. [Issue #6](https://github.com/VolkovIlia/deadlion-studio/issues/6)

## [4.6.8] - 2026-11-28

- Use `operationSeconds` and the remaining campaign budget for structural baseline and comparison scans. Pass OMP cancellation into campaign setup and milestone transitions, and reuse matching final structure measurements in the comparison report. [Issue #4](https://github.com/VolkovIlia/deadlion-studio/issues/4)

## [4.6.7] - 2026-11-28

- Resolve a recorded LSP failure with complete native diagnostics from the required server for the current checkout fingerprint. A later edit invalidates the evidence and a different server cannot clear the failure.
- Give the OMP agent the available alternative recovery strategy after an unchanged LSP failure. Semantic recovery includes the affected path and the native diagnostic action. [LSP recovery in OMP](docs/omp-recovery.md#recovering-from-an-lsp-failure)

## [4.6.6] - 2026-11-28

- Apply qualifying functional evidence from an independent OMP run to the active task when its checkout fingerprint, pinned inputs and approved test scope match. Preserve the active task's baseline, policy and remaining gates.
- Let the agent attach an older receipt through `deadlion_verify` with `action: "import_receipt"`. Live scripted OMP tests cover transfer, stale inputs, source changes, unrelated scopes and a failing local check. [OMP receipt reuse](docs/omp-recovery.md#scoped-test-evidence-from-another-omp-run)

## [4.6.5] - 2026-11-28

- Return verification failures to the OMP agent through native advisory continuation. Resume legacy approval waits with the original task and baseline. Keep explicit budgets and final receipt checks.
- Start, advance, defer and replan campaigns from the model-facing verifier. The OMP workflow carries technical artifacts through to human review of the result.
- Verify Python import-test grouping against the recorded baseline and a full native pytest run. Bind the evidence to the exact checkout, even when the detection baseline also changes.

## [4.6.4] - 2026-11-28

- Keep the OMP Goal active when the installed verifier changes during a turn. Record `AWAITING_RESTART · NOT VERIFIED` without a forced corrective turn.
- Resume the existing task after reloading the updated plugin. If the Core, analyzers, inputs and approvals match, run fresh checks against the original baseline and record both integration fingerprints. Cached and campaign final receipts must match the loaded verifier. [Resume after an update](docs/omp-recovery.md#resume-after-a-plugin-update)

## [4.6.3] - 2026-11-28

- Record missing scope approval and unreviewed test revisions as `AWAITING_APPROVAL · NOT VERIFIED`. Keep the native OMP Goal available for authorized independent work.
- Approve scoped checks and a reviewed test revision in the existing standalone task with `/deadlion approve-tests`. Retain the original baseline and run a fresh verification for acceptance.
- Remove implicit interactive task budgets. Preserve explicit limits and require `--seconds` for unattended `dl-omp` runs.
- Recover from local verification failures and continue ready independent milestones when the checkout matches its checkpoint. [OMP recovery, migration and verification](docs/omp-recovery.md)

## [4.6.2] - 2026-11-28

- Show request preparation and the reason for a stopped task in the OMP composer. A message sent after a stop or checkout change can start a fresh task with confirmation, without renewing the previous budget.

## [4.6.1] - 2026-11-28

- Require explicit approval of the functional scope for discovered tests. Empty and partially skipped suites no longer certify a change.
- Recover interrupted refactoring milestones, record approved plan revisions and archive campaigns with their receipts. Required plan constraints must resolve to executable gates.
- Preserve structural history across unambiguous function moves and renames. Block inconclusive measurements and worktree/index mismatches.
- Exercise native Go, Rust and Java diagnostics with scripted OMP. Remove the two whole-workspace snapshots from advisory LSP calls. [Migration and verification report](docs/omp-4.6.1.md)

## [4.6.0] - 2026-11-28

- Verification receipts bind functional coverage and workload oracles to the applicable paths. An unresolved coverage gap prevents acceptance.
- Discover project commands and analyzers with OMP setup. Read-only work stays in Standard, and explicit task transitions preserve the original baseline and remaining budget.
- Resume an approved refactoring DAG across sessions. Each milestone has scoped writes, structural ratcheting and a receipt. The final gate compares cumulative changes with the original baseline.
- Check the current workspace again after OMP RPC completes. Live tests exercise pinned OMP binaries and native analyzers with scripted transport. The scaling benchmark compares strict snapshots against 4.5.0. [Guide](docs/omp-4.6.md) · [Evidence and limitations](docs/omp-4.6-report.md)

## [4.5.0] - 2026-11-28

### Native OMP integration

- Install the package once and use OMP 19.2.1 normally. The package provides the engineering skills and agents, the `/deadlion` command and one model-facing verifier.
- Pin the baseline and correction budget for the task. The main session checks changes from edits, shell commands, external writers and parallel subagents, including after a commit or restart.
- Use OMP's own LSP for diagnostics and targeted hover. Send compact findings to the agent and retain the complete evidence on disk.
- Enforce approved functional checks, algorithm contracts, resource limits and plan steps. Missing mandatory evidence blocks completion. The RPC launcher checks the final receipt and returns a machine-readable verdict.
- Run Scaling Analyzer and native Autoresearch through the task policy. Evolution verifies the frozen training and holdout workloads and records the accepted revision for operator promotion.
- On Fedora 44, a short scripted prompt on a 10,000-file fixture took a median of 410 ms with extensions disabled and 1,270 ms with Deadlion enabled. Real-model quality improvement remains unverified. [Measurements, integration tests and limitations](docs/omp-engineering.md)

### Core changes since the last public release

The following features first landed on `main` at core version 4.4.0 and are included in this release. [4.4.0 baseline](https://github.com/VolkovIlia/deadlion-studio/commit/21d817529b25c55d3ecdcec9b80c1ca80024ea20)

- Measure scaling on fixed-seed multidimensional workloads using `dl-perf scale`. Compare held-out predictions, paired ratios and observed time/memory tradeoffs.
- Enforce independent numerical, property and state oracles, extended resource budgets and approved contracts in OMP and CI.
- Isolate Evolution candidates with explicit files and separate training and holdout verification. Report fast Python AST hints after edits and select project-native tools for review.
- Replay saved measurements and export individual samples to CSV or Extra-P JSON Lines. The verification report covers the membership and sorting experiments, local OMP runs, and limits of the coding-agent pilot. [Measurements and reproduction commands](docs/scaling-verification.md)

## [4.3.0] - 2026-11-28

- The core plugin runs executable time and resource contracts, structural performance diagnostics and isolated OMP experiments.
- Pull requests exercise current and previously approved workload contracts. The CLI records raw timings, executable hashes, profiler evidence and inconclusive results.
- The repository includes audited upstream revisions, paired fixtures, a labelled warning corpus and a controlled coding-agent evaluation.

## [4.2.0] - 2026-10-13

First public release. Earlier versions were developed privately.

### Added

- `deadlion` 4.2.0, the core plugin:
  - pipeline skills `workflow`, `product-discovery`, `ux-design`, `decompose`,
    `unix-design`, `write-plan`, `build`, `ui-verify`, `review`, `verify`, `commit` and
    `release`;
  - engineering skills `suckless-code`, `testing`, `debug` and `scaffold`;
  - subagents `researcher`, `implementer` and `reviewer`;
  - tools `dl-size`, `dl-budget`, `dl-guard`, `dl-new`, `dl-contrast` and `dl-tui`;
  - hooks: `dl-size` and `dl-contrast` after every Write/Edit, `dl-guard` before
    `git commit`;
  - program templates for C, Rust, Rust terminal UIs (`rust-tui`) and POSIX sh, each
    with `make dist`;
  - a UI target ladder (CLI, filter, TUI, native GUI, web) with gates per rung;
  - skill-trigger evals.
- `deadlion-triz` 4.0.0, an optional plugin with `triz-inventive-solver`.
- `scripts/export-skills` to use the skills from Codex and GitHub Copilot.

[Unreleased]: https://github.com/VolkovIlia/deadlion-studio/compare/v4.6.36...HEAD
[4.6.36]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.6.36
[4.6.35]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.6.35
[4.6.34]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.6.34
[4.6.33]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.6.33
[4.6.32]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.6.32
[4.6.31]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.6.31
[4.6.30]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.6.30
[4.6.29]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.6.29
[4.6.28]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.6.28
[4.6.27]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.6.27
[4.6.26]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.6.26
[4.6.25]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.6.25
[4.6.24]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.6.24
[4.6.23]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.6.23
[4.6.22]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.6.22
[4.6.21]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.6.21
[4.6.14]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.6.14
[4.6.13]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.6.13
[4.6.12]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.6.12
[4.6.11]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.6.11
[4.6.9]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.6.9
[4.6.8]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.6.8
[4.6.7]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.6.7
[4.6.6]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.6.6
[4.6.5]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.6.5
[4.6.4]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.6.4
[4.6.3]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.6.3
[4.6.2]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.6.2
[4.6.1]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.6.1
[4.6.0]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.6.0
[4.5.0]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.5.0
[4.3.0]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.3.0
[4.2.0]: https://github.com/VolkovIlia/deadlion-studio/releases/tag/v4.2.0
