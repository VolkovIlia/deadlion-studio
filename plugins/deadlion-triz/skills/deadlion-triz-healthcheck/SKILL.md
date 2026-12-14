---
name: deadlion-triz-healthcheck
description: "Diagnose installed Deadlion TRIZ. Use only for an explicit plugin diagnosis, verification, test or health check; distinguish reader invocation errors, package faults and solver behavior."
---

# Deadlion TRIZ healthcheck (diagnostic protocol 3)

Release marker: `DLTRIZ-4111-HEALTH-83F1`. Report it as runtime evidence only if an installed-skill reader returned this exact file in the current session. A source/archive read is useful for repair but is not runtime evidence.

## Resolve the current host before diagnosing the plugin

1. Inspect the available tool schema and current skill catalog. With `skills.read`, use the `package` supplied by `skills.list`; use that same package plus the exact `resource` for a supporting file. Do not pass `uri` instead of `package`. Follow catalog pagination. Use the actual skill package and resource locators, not remembered aliases from another session.
2. Use `api_tool.read_resource` only on a host that actually exposes it, and only with a locator returned by that host's resource discovery. Do not translate between `skill://...` and `skills://plugins/...`, guess a path case, or retry a made-up address as if it were advertised.
3. For an executor, locate the installed package through `skills.installations` or the installation record returned by `skills.read`, then inspect its files. Record this as `executor.installed_file` on the executor surface. A staging checkout, update archive or source-management response is not an installed package. Never edit an installed cache to make a verification pass.
4. A rejected argument, unverified locator, missing reader or aborted call is NOT_TESTED for runtime. Preserve its error and identify the call stage. Correct an invalid invocation once using the documented schema; use the actual result of the corrected call. Do not reinstall or blame the plugin solely because the diagnostic call was invalid.
5. The automatic catalog may omit explicit-only healthcheck, probe and compatibility skills. Their absence there is not a missing package. Discover their locations with `skills.installations` using the known plugin package and skill names from the verified inventory; then use its exact returned Cloud package/resource or executor path. This lookup is discovery, not a runtime read. The required automatic entry point is `deadlion-triz-core`. Only a catalog explicitly covering all installed skills can establish an absent explicit-only skill.
6. In **Oh My Pi (OMP)**, use `omp skill list --json` and `omp plugin list --json` for native discovery. Read discovered skills with `read({"path":"skill://<name>:raw"})` or `omp read skill://<name>:raw`; read a reference with `skill://<name>/<relative-path>:raw`. The `:raw` selector avoids display wrappers during content comparison. Record `reader_api: omp.read`, `surface: executor`, the exact URI and the actual profile/project context. A filesystem fallback remains a separate `executor.installed_file` observation. Do not require ChatGPT APIs in OMP. For this host, resolve optional skills from native discovery and verified install paths instead of `skills.installations`.

## Collect independent evidence

Record the exact plugin ID, published version and release ID, catalog scope and completeness, complete independent source inventory, and each actual runtime read. The published version does not prove which version this session loaded. Compare the inventory and identity with [the diagnostic contract](references/diagnostic-contract.json). If the installed diagnostic reader is unavailable, obtain the contract and classifier through the independent source-management interface; a failed component cannot be required to diagnose itself.

For GitHub/OMP distributions, an independently fetched source checkout at an
immutable commit is the source inventory; record that commit as the release
identity and the manifest's version. The installed cache alone is not an
independent source. OMP may list all five skills by default: its native loader
does not apply `agents/openai.yaml` invocation policies. Optional
`skills.manualSkills` configuration hides auxiliary skills from automatic
selection while preserving explicit invocation and native reads. Do not
classify either supported discovery configuration as a package fault.

Read the core first. Independently attempt the probe, probe reference, healthcheck, compatibility solvers and their references only through verified locators supported by the current host. Record unavailable reads as NOT_TESTED. Compare each successful read with the independently expected marker or exact source content, ignoring only documented reader wrappers. An empty successful response is FAIL only after establishing that a valid read actually ran. Retained 4.1.6 markers identify unchanged compatibility files, not the current release.

Read a known-good installed skill from another plugin using the **same reader API, surface and runtime context**. Do not invoke that unrelated workflow or modify it. An executor control cannot prove that a cloud read failed specifically for this plugin. Use a separate control for each surface being evaluated.

### Observation fields

Supply the following fields to `scripts/diagnose.py`; record facts rather than filling missing evidence with assumptions:

- Top level: `published_version`, `release_id`, `discovered_skills`, `discovery_complete`, `discovery_scope` (`automatic` or `all`), `source_files`, `source_complete`, `runtime`, `control` or `controls`, `behavior`, `behavior_skill`, and `math`.
- Each runtime/control observation: `origin: installed_reader`, exact `uri`, `reader_api` (`skills.read`, `api_tool.read_resource`, `omp.read` or `executor.installed_file`), `reader_context` identifying the observed session/environment, `surface` (`cloud` or `executor`), and `locator_origin` (`advertised` or `verified_installation`). `omp.read` is an executor reader; a Cloud or filesystem control cannot validate its context.
- Also record `request_valid`, `call_completed`, `read` (`PASS`, `FAIL`, `NOT_TESTED`), `error_stage`, actual `error`, and the returned `marker` or `source_content_match`. A successful call uses no error stage; a completed valid read failure uses `read`. Invalid invocation, locator, aborted and transport stages do not establish an installed-resource failure.
- A control additionally needs `different_plugin: true`. Use `controls` for multiple reader contexts; `control` is the single-context shorthand.
- Optional `attempts` holds complete observations in chronological order. Preserve a rejected attempt, then the corrected read. A successful current identity check resolves earlier invocation errors; it does not erase their history. Valid completed attempts in one observation must share the same reader API, context and surface; record a fallback to another surface separately.

Keep cloud and executor results labeled separately, even when both were observed in one report. Never describe a source or executor success as a cloud-reader success. Old protocol-2 observations without provenance may be insufficient for protocol 3; do not silently invent their missing fields.

## Test solver behavior and mathematical fixtures

If the core loads with matching identity, apply it to the filtration problem: the system needs a small pore for particle retention and a large effective passage for flow. Require AC, mirrored TC-1/TC-2, PC, OZ/OT/SFR, IFR, at least two causally distinct mechanisms, and falsifiable acceptance criteria for **both** retention and useful flow. Mark proposed numerical thresholds as assumptions. Do not substitute a generic or source-only answer for actual installed-skill behavior.

Run the core's behavior test even if an optional reference is unavailable. If only a compatibility solver loads, test and identify that solver; its success does not prove primary-core readiness. If no solver loads, behavior is NOT_TESTED.

Independently calculate both fixtures in the contract. For the normalized cusp potential, verify the polynomial, discriminant, stationary roots and their classifications using higher derivatives at degenerate points. For Bartini LT, verify the exponent addition, diagonal and intersection; retain its heuristic-only status. Mathematical correctness never upgrades an untested or failed runtime read.

## Classify and report

Run the packaged `scripts/diagnose.py` on genuine observations when Python is available; otherwise follow the same rules manually. The script classifies supplied evidence and is not an API client. Its regression tests use simulated observations and cannot establish that the installed plugin works.

- Invocation, locator and interrupted-call faults identify the diagnostic procedure. Correct that procedure before attributing a fault to the plugin.
- `DISCOVERY_MISSING` applies to the required entry points within a complete, stated catalog scope. Incomplete discovery remains NOT_TESTED.
- `SOURCE_UNAVAILABLE` and `PACKAGE_INCOMPLETE` concern independent source access or a complete source inventory.
- `RELEASE_MISMATCH` and `RUNTIME_IDENTITY_MISMATCH` distinguish published version and actually loaded bytes. A newly saved release with old runtime bytes is not a verified reinstall.
- `PLUGIN_RUNTIME_READ_FAILURE` requires genuine target read failures with matching discovery, source and same-context positive controls. It suggests materialization, binding, access or routing problems; a generic internal error cannot reveal the exact server-side cause.
- Shared-reader, partial-skill and reference failures must be qualified by the tested reader and runtime surface. A control on another surface is insufficient.
- `SOLVER_BEHAVIOR_FAILURE` and `MATH_FIXTURE_FAILURE` require actual failed tests. Missing evidence remains `INSUFFICIENT_EVIDENCE`/NOT_TESTED.

`core_ready` is PASS only after current primary-core runtime identity and actual core behavior pass. A proven core read, identity or behavior failure makes it FAIL; otherwise it is NOT_TESTED. Overall PASS still requires all required identity checks, independent controls, source inventory, discovery, version, core behavior and math. Do not call incomplete coverage a complete package PASS; report a working core alongside any untested optional surface.

Return the version/release, tested reader surfaces, raw errors, fault codes, core readiness, overall status, next discriminating test and limitations. Do not invent host logs, infer service-wide outages, or mutate the plugin merely to satisfy the diagnostic report.
