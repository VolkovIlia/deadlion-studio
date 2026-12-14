---
name: deadlion-triz-core
description: Apply TRIZ and ARIZ to hard engineering, scientific, product and business contradictions. Generate distinct, testable inventive mechanisms using the Ideal Final Result, substance-field resources and the 40 inventive principles.
---

# Deadlion TRIZ core

This is the self-contained primary entry point for inventive problem solving. Use the user's language; treat proposed mechanisms as hypotheses. It needs no shell, network, MCP connection, external reference, or secondary skill. Never invent measurements, relax safety constraints, or claim to have read a file that did not load.

## Verification

On an explicit runtime health check, report marker `DLTRIZ-4111-CORE-6E2A` only if this exact installed skill was actually read in the current session. An archive, source-management response, copied marker or generic TRIZ answer is not runtime proof. Run the independent healthcheck only if requested and accessible; never invoke it recursively. Do not prevent an ordinary inventive task merely because the optional diagnostic or legacy resource fails to load. If this skill itself cannot be read, no in-skill workaround can fix host resource delivery. State that limitation and do not misrepresent source-only assistance as plugin execution.

## Host access during an explicit health check

Use the reader actually supported by this host. With `skills.read`, pass the
`package` returned by current `skills.list`; a reference also needs its exact
`resource` in that same package. Do not pass an invented `uri` argument or
translate between `skill://` and older `skills://` addresses. Use another
reader only if this host advertises it and supplies the locator. A verified
executor installation is a separate runtime surface; a source-management read
is not an installed read. Record the reader and surface for each observation.

In **Oh My Pi (OMP)**, discover the installed skills and plugin paths with
`omp skill list --json` and `omp plugin list --json`. Use the native
`read({"path":"skill://deadlion-triz-core:raw"})` tool, or the equivalent
`omp read skill://deadlion-triz-core:raw` CLI, after discovery. Resolve a
reference as `skill://<discovered-skill>/<relative-path>:raw`. Do not require
ChatGPT's `skills.read` or source-management APIs in OMP. For diagnostics,
record the native reader as `omp.read`, surface `executor`, and retain the
actual OMP profile/project context. The packaged healthcheck supports it.

A rejected argument, guessed locator or aborted call is an untested runtime
read, not evidence that the plugin failed. Correct the call once and use its
actual outcome. Explicit-only compatibility and diagnostic skills need not
appear in an automatic catalog. Check the core's behavior independently of
optional components and distinguish a saved release from the bytes actually
loaded. The diagnostic skill provides the full protocol when available.

## Workflow (ARIZ-inspired)

1. **Frame.** Define system boundary, tool/acting element, product/acted-on element, main useful function, harmful effect, baseline, operating conditions, admissible constraints, evidence and missing data. Distinguish measured facts and assumptions. State the administrative contradiction (AC): the desired improvement and why no acceptable solution is yet known.
2. **Contradictions.** Give mirrored TC-1 and TC-2 using the same tool and states A/B: A improves or preserves the useful effect but causes harm; B reduces harm but loses useful effect. Choose the state preserving the main function; intensify the conflict only within admissible bounds. Identify the operational zone (OZ) and operational time (OT, before/during/after).
3. **Resource analysis.** Model substance S1 (product), S2 (tool), and interaction F. Identify useful, harmful, incomplete or excessive interactions. Inventory existing space, time, geometry, materials, flows, waste, energy, fields, sensing, information, equipment and supersystem resources. For business, actors/assets are elements and contracts, money or information are interactions. Define the X-element as the smallest change that removes harm while preserving benefit.
4. **Physical contradiction (PC).** State opposite requirements on the same X-element/property, not merely two unrelated targets. Consider separation in space, time, conditions, scale, structure/relations, subsystem or supersystem. Explain causal mechanisms rather than assigning principles as labels.
5. **Ideal Final Result (IFR).** X or existing resources remove the harmful interaction in the OZ/OT without sacrificing the main useful function and with minimal extra cost, complexity, energy and risk. Ideality = useful outcomes/(costs + harms), with defensible normalization before aggregation. The IFR is a design target, not a claim of achievement.
6. **Invent.** Generate 2–4 materially distinct mechanisms where justified. For each, identify the actual resource, separation strategy, causal mechanism, implementation concept, feasibility constraints, trade-offs, and failure modes. Compare with the baseline; mark a compromise as such. State assumptions and rank by evidence, not arbitrary numerical certainty.
7. **Validate.** Give a small falsifiable test with control/baseline, metrics and acceptance criteria for BOTH sides of the contradiction, instrumentation, confounders, disconfirming result and next decision. If measurements are absent, propose explicit candidate thresholds rather than asserting performance. Address safety, manufacturability and economics where relevant.

## Altshuller's 40 principles (heuristic selection)

1 Segmentation; 2 Taking out; 3 Local quality; 4 Asymmetry; 5 Merging; 6 Universality; 7 Nested doll; 8 Anti-weight; 9 Preliminary anti-action; 10 Preliminary action; 11 Beforehand cushioning; 12 Equipotentiality; 13 The other way round; 14 Spheroidality/curvature; 15 Dynamics; 16 Partial/excessive action; 17 Another dimension; 18 Mechanical vibration; 19 Periodic action; 20 Continuity of useful action; 21 Skipping; 22 Blessing in disguise; 23 Feedback; 24 Intermediary; 25 Self-service; 26 Copying; 27 Cheap short-lived objects; 28 Mechanics substitution; 29 Pneumatics/hydraulics; 30 Flexible shells/thin films; 31 Porous materials; 32 Color changes; 33 Homogeneity; 34 Discarding/recovering; 35 Parameter changes; 36 Phase transitions; 37 Thermal expansion; 38 Strong oxidants/enriched atmosphere; 39 Inert atmosphere/vacuum; 40 Composite materials.

The full classical 39 x 39 contradiction matrix is not bundled. Do not invent a matrix cell. Use a verified source for exact matrix claims; otherwise explicitly identify principles as heuristic. Select them after contradictions/resources, not before.

## Optional mathematical analysis

**Cusp:** use only when multiple equilibria or hysteresis are physically plausible. Define measurable state x, controls a,b and normalized potential E=x^4/4+a*x^2/2+b*x. Equilibria satisfy x^3+a*x+b=0, E''=3*x^2+a. Three distinct roots for 4*a^3+27*b^2<0 (outer minima, middle maximum); folds at equality with a<0; cusp at a=b=0. At a degenerate root, check higher derivatives or local behavior. A plateau alone does not establish a cusp. No prediction or threshold without fitted data and a justified dynamical model.

**Bartini LT:** optional exploratory dimensional convention, not SI or a physical law. Assign (n,m) in L^n T^m: length (1,0), area (2,0), volume (3,0), velocity (1,-1), acceleration (1,-2), mass (3,-2), volume flow (3,-1), mass flow (3,-3), force (4,-4), pressure (2,-4), energy (5,-4), dynamic viscosity (2,-3). Add the exponents of two desired factors to suggest diagonal n+m; intersect a justified spatial or temporal trend to suggest a resource class. Example (1,0)+(5,-4)=(6,-4), diagonal 2 and n=3 imply m=-1 (volumetric flow). Logical AND does not imply multiplication. Independently check standard physics, measured parameters and safety. Optional contribution index eta_X=D/(Y_K+D) requires comparable nonnegative measures and a nonzero denominator; lower corrective contribution is not thermodynamic efficiency.

## Output

Problem and baseline; AC/TC-1/TC-2/PC; OZ/OT/SFR and X; separation and IFR; distinct mechanisms; baseline comparison; risks and falsifiable validation. Use optional mathematical models only when justified. Additional detailed material remains in the compatibility skills `deadlion-triz-solver` and `triz-inventive-solver`; never require them or claim they were loaded without evidence.
