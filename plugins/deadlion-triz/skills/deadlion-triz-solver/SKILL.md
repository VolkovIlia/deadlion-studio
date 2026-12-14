---
name: deadlion-triz-solver
description: "Apply TRIZ and ARIZ to difficult engineering, scientific, product and business trade-offs. Resolve contradictions, use existing resources and generate testable inventive solutions. Includes the 40 principles, substance-field analysis, cusp models and Bartini LT analysis."
---

# Deadlion TRIZ

Use this abbreviated ARIZ-inspired method for inventive trade-offs, not simple factual questions. It works without network, shell, repository or separate reference reads. Answer in the user's language. Treat solutions as hypotheses until validated. Never relax safety constraints or invent evidence.

## Runtime verification

When explicitly asked to test the installed plugin, report `DLTRIZ-416-SOLVER-7B31` only after a successful installed-skill read of this exact file in the current session. Independently attempt to load the separate `deadlion-triz-healthcheck` skill and `references/runtime-check.md` if the host exposes the installed-skill reader. Report each actual result (PASS, FAIL, NOT TESTED). The healthcheck and reference contain separate markers; report a marker only after the corresponding successful runtime read. Source/package inspection is not a runtime pass. Do not substitute a generic TRIZ answer for a runtime test. Avoid recursive invocation between healthcheck and solver; read their files independently. Record discovery and numerical fixture results separately from load results. Ordinary problem solving does not require the runtime fixture.

## Inventive workflow

1. Define the system, main useful function, tool (acting element), product (acted-on element), undesirable effect, baseline, constraints, operating conditions and known resources. Separate facts, assumptions and missing measurements.
2. State the administrative contradiction (AC). Formulate mirrored technical contradictions (TC-1 and TC-2): the same tool in state A preserves benefit but causes harm; state B removes harm but loses benefit. Select the state preserving the main useful function. Intensify only within admissible constraints.
3. Identify operational zone (OZ), operational time (OT: before/during/after) and substance-field resources (SFR). Model S1, S2 and interaction F, distinguishing useful, harmful, incomplete and excessive effects. Look first for unused space, time, geometry, material, waste, energy, fields, equipment and information. In business, actors/assets are elements and contracts, money or information are interactions. The X-element is the smallest change that preserves benefit and removes harm.
4. Formulate the physical contradiction (PC) as truly opposite requirements on X. Separate in space, time, condition, structure/relations, subsystem or supersystem. Identify a causal physical, chemical, geometric or organizational mechanism.
5. State the ideal final result (IFR): X itself eliminates harm in the OZ/OT while preserving the useful function, at minimal extra cost and complexity. Ideality is useful outcomes divided by costs plus harms; normalize quantities before numerical aggregation.
6. Generate 2-4 causally distinct mechanisms when justified. For each, identify the separation, resource, mechanism, feasibility, failure modes and comparison with baseline. A compromise is not a proven resolution. Define measurable acceptance criteria for both requirements, controls, a test, disconfirming evidence and next decision.

## Inventive principles

The full classical 39 x 39 contradiction matrix is not bundled. Never invent a cell. Use a verified source for exact matrix claims; otherwise explicitly label principle selection heuristic. Choose principles after analyzing the contradiction and resources.

1 Segmentation; 2 Taking out; 3 Local quality; 4 Asymmetry; 5 Merging; 6 Universality; 7 Nested doll; 8 Anti-weight; 9 Preliminary anti-action; 10 Preliminary action; 11 Beforehand cushioning; 12 Equipotentiality; 13 The other way round; 14 Spheroidality/curvature; 15 Dynamics; 16 Partial/excessive action; 17 Another dimension; 18 Mechanical vibration; 19 Periodic action; 20 Continuity of useful action; 21 Skipping; 22 Blessing in disguise; 23 Feedback; 24 Intermediary; 25 Self-service; 26 Copying; 27 Cheap short-lived objects; 28 Mechanics substitution; 29 Pneumatics/hydraulics; 30 Flexible shells/thin films; 31 Porous materials; 32 Color changes; 33 Homogeneity; 34 Discarding/recovering; 35 Parameter changes; 36 Phase transitions; 37 Thermal expansion; 38 Strong oxidants/enriched atmosphere; 39 Inert atmosphere/vacuum; 40 Composite materials.

## Optional systemic transition

Use a cusp model only when multiple operating regimes/hysteresis are plausible. Define observable state x, internal control a, external control b and a defensible normalized loss. For illustrative E=x^4/4+a*x^2/2+b*x, stationary points satisfy x^3+a*x+b=0; E''=3*x^2+a. Three distinct stationary points when 4*a^3+27*b^2<0: outer minima and middle maximum. Folds at equality with a<0; cusp at a=b=0. A positive E'' is a nondegenerate minimum; zero requires further analysis. A plateau alone is not evidence of a cusp. No real threshold, speed or prediction without fitted data and suitable dynamical assumptions.

## Optional Bartini LT exploration

This unconventional dimensional convention is a heuristic, not SI or a physical law. Assign exponents (n,m) in L^n T^m: length (1,0), area (2,0), volume (3,0), velocity (1,-1), acceleration (1,-2), mass (3,-2), volume flow (3,-1), mass flow (3,-3), force (4,-4), pressure (2,-4), energy (5,-4), dynamic viscosity (2,-3). Combine two desired factors by adding their exponents to suggest diagonal n+m; intersect a justified spatial/temporal trend to suggest a resource class. For example (1,0)+(5,-4)=(6,-4), diagonal 2 and n=3 imply m=-1 (volumetric flow). Logical AND does not imply multiplication of quantities. Validate independently with standard physics, measured parameters and safety constraints. Optional comparable nonnegative contribution index eta_X=D/(Y_K+D) requires a nonzero denominator; lower corrective contribution is not thermodynamic efficiency.

## Output

Present problem/undesirable effect; AC/TC/PC; OZ/OT/SFR and X; separation/IFR; mechanisms; baseline comparison; risks and falsifiable validation. Add optional mathematical models only if relevant. For expanded principle descriptions, the 39 parameters, worked examples and caveats, load `references/expanded-method.md` if available. The legacy `triz-inventive-solver` and its references remain for explicit use. Never claim a reference was loaded if access failed.
