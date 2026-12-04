---
name: workflow
description: "Runs the deadlion pipeline (product → design → decompose → architecture → plan → build → review → verify) through plain-text artifacts in .dev-docs/. Use when the user starts a new product, system, feature or multi-step change, or asks what to do next."
argument-hint: "<idea or feature>"
---

# Feature workflow

Stages are independent skills connected by files. The contract (layout, header,
required sections) is `${CLAUDE_SKILL_DIR}/references/artifacts.md`; read it before
writing any artifact.

## Stages

| # | Stage | Skill | Writes |
|---|---|---|---|
| 1 | Product | `/deadlion:product-discovery` | `product.md` |
| 2 | Design (UI only) | `/deadlion:ux-design` | `design.md` |
| 3 | Decompose (multi-project only) | `/deadlion:decompose` | `.dev-docs/system.md` |
| 4 | Architecture | `/deadlion:unix-design` | `arch.md` |
| 5 | Plan | `/deadlion:write-plan` | `plan.md` |
| 6 | Build | `/deadlion:build <slug>` | code, flips `plan.md` checkboxes |
| 7 | UI check (UI only) | `/deadlion:ui-verify` | — (fixes until design.md gates pass) |
| 8 | Review | `/deadlion:review` | `review.md` |
| 9 | Verify | `/deadlion:verify` | — (VERIFIED / NOT VERIFIED report) |
| 10 | Release (on request) | `/deadlion:release <dir> <version>` | tarball, .sha256, tag |

Commits happen only on user request via `/deadlion:commit`.

## Autonomous OMP workflow

1. Inspect `/deadlion status` in the original checkout and OMP session. Resume the **campaign**, not the last task in chat history.
2. Preflight the plan against the pinned checks. `/deadlion setup` proposes argv, working directories and scopes; discovery does not approve execution. Report missing checks before editing.
3. Start `deadlion_verify` with `action=campaign` and the project-relative plan path. Keep the original baseline. Use `Status: active` for technical artifacts you have checked; revise them without waiting for document-by-document approval.
4. Work only on the ready milestone selected by the controller. Run `deadlion_verify`; use its campaign ID, reason, receipt scope and next action. Repair a failed application check, wait for the operator or continue an independent node **as instructed by that result**.
5. A pending operation belongs to the controller. Leave the checkout unchanged while it collects. Reopen the same session after a verifier upgrade. For a delegated campaign the controller can requalify its own system Python, including a previously paused milestone, after measuring its structural analyzer and checking that the test interpreter and all other pins are unchanged. Continue the same reservation and obtain a fresh gate; other requalification challenges still need operator review.
6. Deliver milestone receipts and the final receipt for the current bytes. An unchanged checkout, baseline capture or checked plan box is not evidence of implementation. State external acceptance separately.

**Delegated plan checks.** On an existing campaign, plain `refactor run` schedules checks already granted. The owner can instead use `/deadlion refactor run --plan-checks` once: it delegates supported commands from the registered `Verify:` fields and narrowly scoped named pytest checks. `/deadlion refactor automate` previews the proposal without executing it. Keep the same session, campaign and baseline; do not request `/new` or ask the operator to enter each test command.

Continue the delegated campaign when a technical replan adds a prerequisite. At the clean checkpoint the owning controller can schedule the ready substep with its unique failed parent’s complete native test command group: identical `Verify`, unchanged pins, narrower file scope, and a recorded replan and refusal. No operator digest, new command, or transferred PASS is involved. A deferred milestone can return to READY once a newly accepted prerequisite changes its recorded blocker input. A retry always needs a fresh gate.

Manual revisions, broader scopes, different runners or new interface evidence are not implicit grants. Use `deadlion_verify` with `action=plan_checks` for review of eligible changes outside automatic inheritance. An existing operator proposal does not authorize a substep by itself.

For an existing shared interface, inspect the producer and consumer assertions first. In that same preview pass `milestone`, `path` and `components` (a JSON string mapping every affected component root to a distinct original functional check name). Include only suites that exercise the interface behavior. Both sides must subsequently run and pass; neither a filename, a prior receipt nor a todo proves coverage. Consumer fixtures are pinned: if another milestone will edit them, review the interface after that work instead.

For unattended startup, the external operator policy may pin `autonomousPlanChecks` to `{"root":"/absolute/checkout","plan":".dev-docs/features/example/plan.md"}`. In that mode `action=campaign` binds supported native test commands itself. Standalone script commands require exact argv in the optional `scripts` list; no shell evaluation. A project-local policy or an edited policy file is not a standing grant.

When preflight names a missing invariant, inspect the relevant behavior and an existing baseline test. Call the native `deadlion_verify` tool directly, not through bash or eval, with `action=bind_invariant`, the milestone ID, affected path, obligation, exact pytest node ID (including its parameter ID when applicable) and a reason. `binding: REGISTERED` schedules that check; it does not certify the invariant. Only a passing result for that exact node counts. Leave behavior that the test does not exercise unverified.

In a waiting campaign the main agent may update its native todo list to record a blocker. A todo is not a milestone result. If no baseline test exercises a required behavior, record that gap rather than binding an unrelated test.

A quiet pytest run is verified from native test phases, not terminal dots. Do not ask the operator to set `PYTEST_ADDOPTS` or retry an old milestone. On a failed test call, repair the implementation in the current reservation and rerun the unchanged check. Passing tests on unchanged bytes are not an implemented milestone.

If native Pyright alone reports missing imports on a delegated pytest path, request `deadlion_verify` before changing dependencies or rolling back. When the runner and server are uniquely pinned, the gate verifies the same document with the test interpreter and records both observations. A failing type check is not a passing pytest result, and a passing pytest result cannot clear a type error.

For delegated `python -m pytest` checks at the project root, add regression cases without rewriting existing tests or fixtures. The gate runs the original tests on the candidate, the revised suite on checkpoint production code, and the revised suite on the candidate. At least one added assertion must fail on checkpoint code and every selected case must pass on the candidate. Do not delete the regression, supply real credentials or roll back the shared checkout to produce this evidence.

A delegated mixed Python milestone may create a `tests/test_*.py` module (including in subdirectories) explicitly named in both its scope and pinned pytest targets. It is not a baseline invariant. The controller verifies its absence in the checkpoint, requires an added assertion in that module to fail on checkpoint production and pass on the candidate, and repeats the proof at final comparison. Collection, setup and import errors are not failing assertions.

These trials use a private read-only file view, synthetic offline credentials and no host network. For locally cached digest-pinned PostgreSQL/pgvector and Redis images in a supported test Compose manifest, the controller starts fresh services over private Unix sockets per trial. It does not execute Compose commands or mount its volumes. Missing prerequisites are not passing evidence.

An incidental note or `done` checkbox is not a technical plan revision. On an owned attempt the controller can archive these annotations, restore the registered Markdown and require a fresh gate. Leave code and test edits intact; do not reset the checkout.

Technical autonomy does not authorize a new policy, changed oracle, release or work outside the approved scope.

## Interactive review procedure

1. Pick `<slug>`: kebab-case from the argument (`notes app` → `notes-app`). If a matching dir already exists in `.dev-docs/features/`, reuse it.
2. Read state: `ls .dev-docs/features/<slug>/ 2>/dev/null` and the first two lines of each file, plus the first two lines of `.dev-docs/system.md`. These are the only state; never keep state elsewhere.
3. Choose the stages with the scale rules below. Tell the user the chosen route in one line.
4. Next stage = first chosen stage whose file is missing (or, for build, `plan.md` still has `- [ ] done`).
5. Gate: before running a stage, check that every input file has `Status: approved`. If one is `draft`, show it (or summarize it, with the path) and ask the user to approve or change it. On approval, edit the line to `Status: approved`. Never self-approve.
6. Run the stage's skill. It writes its file with `Status: draft`.
7. Stop after each artifact-producing stage for approval; continue straight through build → ui-verify → review → verify.

## Scale rules

Apply in order; combine all that match.

- Change touches ≤1 file and no UI → `write-plan` inline (no file needed), then `build`, then `verify`. Skip everything else.
- Value or users are unclear → start at `product-discovery`.
- Value and users are clear → skip `product-discovery`; the request is the input.
- Any UI → include `ux-design`; after build, run `ui-verify`.
- `system.md` missing and any of: ≥3 distinct jobs, >1 process or runtime (daemon + CLI, server + UI), estimated >2000 SLOC, existing code fails `dl-budget` → include `decompose`.
- `system.md` exists and the change adds a sub-project or changes a contract → include `decompose` (it sets system.md back to draft).
- A new component, service or interface → include `unix-design`.
- Everything larger than one file → `write-plan`, `build`, `review`, `verify`.

## Answering "what next?"

In OMP, report the controller's next action and its evidence. In interactive review, report each document as `missing | draft | approved`, then name the next stage.

## Rules

- Skipping a stage is fine; inventing its output is not. Downstream stages fall back to the user's request.
- Upstream file wrong? Go back to that stage and set it to `draft`; do not patch it from a downstream stage.
- Release runs only when the user asks.
- Reply to the user in their language; artifacts are written in the user's language too unless the repo's docs use another.

Select Standard, Performance, Research or Evolution using the performance skill. Carry the mode through the existing stages.
