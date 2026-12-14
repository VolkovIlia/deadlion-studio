# Deadlion TRIZ — self-contained inventive solver

This is the expanded methodology retained from Deadlion TRIZ 4.1.3. It is self-contained: no
repository, external network, shell, MCP server, or separate reference read is
required to apply its methods. The original `triz-inventive-solver` workflow and
its extended references remain in the plugin for explicit legacy invocation.
The instructions here are an abbreviated ARIZ-inspired workflow, not the full
historical ARIZ-85C. TRIZ generates hypotheses, not proof of an invention.

## Invocation and runtime verification

Apply this workflow when a user requests TRIZ/ARIZ or when an important
technical or organizational trade-off cannot be solved by a direct answer.
For simple factual tasks, avoid unnecessary methodology. Answer in the user's
language; the canonical instructions are English.

If the user requests a plugin health check, report separately whether the
host actually loaded this main skill and `runtime-check.md` through
its normal installed-skill mechanism. Quote the release marker from the
reference only if the host successfully returned that reference. Run the
reference's numerical fixture only after reading it. Report PASS, FAIL or
NOT TESTED for each check, with the actual error when available. A package
inventory, source inspection, or an independent TRIZ answer is not evidence of
host loading. Do not require a second file for ordinary problem solving.

## 0. Establish the problem

Identify the system, tool (the acting element), product (the object acted on),
main useful function, concrete undesirable effect (UE), operating conditions,
hard constraints, baseline, and resources. Obtain current facts when they
matter. Label assumptions and missing measurements. Define success in terms of
both conflicting requirements, not one metric alone. No safety limit may be
relaxed to intensify a contradiction.

## 1. Sharpen the contradiction (AC -> TC -> PC -> IFR -> mechanism)

1. **Administrative contradiction (AC):** state the UE that must be removed.
2. **Technical contradiction (TC):** formulate two mirrored states of the same
   tool and product. TC-1: state A provides a benefit but causes harm. TC-2:
   state B reduces the harm but loses the benefit. Choose the state preserving
   the main useful function; intensify it only within admissible constraints.
3. **Resources and X-element:** identify operational zone (OZ), operational
   time (OT: before, during, after), and substance-field resources (SFR).
   Model substances S1 and S2 plus their interaction F; name useful, harmful,
   incomplete or excessive effects. For organizations, actors/assets are
   elements and contracts, information, money or processes are interactions.
   Consider geometry, unused space/time, waste heat/material, pressure,
   environmental fields, already-installed equipment and information. Prefer
   available resources. X is the smallest change that preserves the benefit
   and removes the harm, not necessarily a new physical component.
4. **Physical contradiction (PC):** X must possess genuinely opposite properties
   in the relevant OZ/OT (e.g. rigid and flexible; present and absent). Separate
   requirements in space, time, by condition, by structure/relations, or by
   transferring the function to the subsystem or supersystem. Consider a
   physical, chemical or geometric effect to implement the separation.
5. **Ideal Final Result (IFR):** X itself eliminates the harm in the OZ/OT
   while preserving the useful function, with minimal new cost or complexity.
6. **Mechanism:** translate the separation into a concrete feasible design,
   showing causal links, assumptions, resource changes and validation tests.
   State explicitly whether full resolution is proven, merely hypothesized,
   or still a compromise.

Ideality is conceptually useful outcomes divided by costs plus harms. For a
numerical index normalize components onto comparable scales and declare
weights; never add unlike physical units. Compare every mechanism with the
baseline for benefits, costs, side effects and system complexity.

## 2. Inventive principles

The classical contradiction matrix has 39 improving/worsening characteristics
and suggests principles from its 40-entry catalogue. The full 39 x 39 matrix
is NOT bundled. Never invent an exact cell: use a verified source when needed,
otherwise explicitly label principle selection as heuristic.

Classical parameters, in numerical order:
1 moving weight; 2 stationary weight; 3 moving length; 4 stationary length;
5 moving area; 6 stationary area; 7 moving volume; 8 stationary volume;
9 speed; 10 force; 11 stress/pressure; 12 shape; 13 composition stability;
14 strength; 15 moving duration; 16 stationary duration; 17 temperature;
18 illumination; 19 moving energy use; 20 stationary energy use; 21 power;
22 energy loss; 23 substance loss; 24 information loss; 25 time loss;
26 substance quantity; 27 reliability; 28 measurement accuracy;
29 manufacturing precision; 30 external harmful factors; 31 generated harmful
factors; 32 manufacturability; 33 ease of operation; 34 repairability;
35 adaptability; 36 complexity; 37 detection/measurement difficulty;
38 automation; 39 productivity.

Inventive principles (number, name and mechanism):
1. Segmentation: divide into independently useful parts.
2. Taking out: isolate the needed property or remove the harmful part.
3. Local quality: give different zones different properties.
4. Asymmetry: alter symmetry to suit unequal conditions.
5. Merging: combine adjacent objects or operations.
6. Universality: give one component multiple functions.
7. Nested doll: place objects or paths inside one another.
8. Anti-weight: compensate weight using environmental lift or support.
9. Preliminary anti-action: apply an opposing action before harm arises.
10. Preliminary action: perform part of the work in advance.
11. Beforehand cushioning: prepare protective or compensating measures.
12. Equipotentiality: avoid unnecessary lifting or potential changes.
13. The other way round: reverse the action or make moving parts stationary.
14. Spheroidality/curvature: use curved forms, rolling or rotation.
15. Dynamics: change properties or configuration with operating conditions.
16. Partial/excessive action: avoid costly exactness when admissible.
17. Another dimension: use additional spatial dimensions or the reverse side.
18. Mechanical vibration: exploit vibration or resonance if safe.
19. Periodic action: use pulses or alternate phases instead of continuous action.
20. Continuity of useful action: eliminate idle cycles.
21. Skipping: reduce time spent in a harmful operation if safe and validated.
22. Blessing in disguise: use a harmful factor productively.
23. Feedback: introduce or improve a feedback loop.
24. Intermediary: introduce a temporary, replaceable mediator.
25. Self-service: reuse waste or make the system maintain itself.
26. Copying: use a simpler model, replica or optical equivalent.
27. Cheap short-lived objects: use replaceable elements when lifecycle supports it.
28. Mechanics substitution: use optical, electrical, magnetic or acoustic fields.
29. Pneumatics/hydraulics: use fluid or gas instead of rigid components.
30. Flexible shells/thin films: isolate with a flexible barrier or thin layer.
31. Porous materials: exploit pores, permeability or impregnated substances.
32. Color changes: use changes in color, transparency or luminescence.
33. Homogeneity: use compatible or identical interacting materials.
34. Discarding/recovering: remove spent components or regenerate them.
35. Parameter changes: change state, concentration, flexibility or temperature.
36. Phase transitions: exploit latent heat or phase-related property changes.
37. Thermal expansion: exploit expansion or differing coefficients.
38. Strong oxidants/enriched atmosphere: consider chemical mechanisms only if safe.
39. Inert atmosphere/vacuum: remove unwanted environmental interactions.
40. Composite materials: combine complementary material properties.

Choose principles after the contradiction and resource analysis, not as a
random brainstorming list. Generate 2-4 genuinely different causal mechanisms
where justified, not superficial variations. For each, describe the relevant
separation, resource, feasibility, failure mode, baseline comparison and test.

## 3. Optional systemic transition / cusp model

Use this only when a development plateau, multiple operating regimes, or
hysteresis is plausible. A plateau alone does not establish a cusp. Choose
state x, an internal control a and external control b, and a defensible
normalized loss minimized by the system. For the canonical illustrative model:

    E(x) = x^4/4 + a*x^2/2 + b*x
    stationary: x^3 + a*x + b = 0
    strict nondegenerate minimum: 3*x^2 + a > 0
    three distinct stationary points: 4*a^3 + 27*b^2 < 0
    folds: 4*a^3 + 27*b^2 = 0, a < 0
    cusp: a = b = 0

The two outer stationary points in the three-root region are stable minima;
the middle one is an unstable maximum. Crossing a fold may remove an occupied
minimum. This equilibrium model does not determine the speed or trajectory
of a jump; a dynamical model is needed for those. A finite perturbation over
a barrier is not necessarily a fold. Map x, a, b to real observables, justify
the two-control hypothesis, test for multiple stable regimes/hysteresis and
compare alternative explanations. Do not report numerical real-world thresholds
or forecast innovation without fitted data. Use reversible pilots and explicit
safeguards when proposing a transition. S-curves are qualitative models of
slow growth, rapid improvement and saturation, not proof of a catastrophe.

## 4. Optional Bartini LT exploration

Use this unconventional dimensional convention only for measurable physical
properties. It is a heuristic for proposing a class of X-element, never a
replacement for SI, governing equations, conservation laws or experiments.

LT assignments (n,m denote powers of length and time):
- length (1,0), area (2,0), volume (3,0), velocity (1,-1), acceleration (1,-2)
- mass (3,-2), volumetric flow (3,-1), mass flow (3,-3)
- force (4,-4), pressure (2,-4), energy (5,-4), specific weight (1,-4)
- dynamic viscosity (2,-3), electric charge (3,-2), current (3,-3)
- statistical temperature (5,-4) under the convention's dimensionless k_B assumption

Spatial trends: fixed m, varying n. Temporal trends: fixed n, varying m.
SFR diagonals: n+m is constant. Choose a spatial/temporal trend as a modeling
assumption and combine the two desired factors' LT exponents by addition
(multiplication of their dimensions) to propose an SFR diagonal. Intersect the
trends to suggest a resource class. Logical AND does not generally imply
multiplication of physical quantities. The conventional |n+m| <= 3 heuristic
is not a general physical realizability law.

Example: sealing ampoules requires sufficient heating of the capillary but
limited medication heating. Length (1,0) and melting temperature (5,-4) give
(6,-4) and diagonal n+m=2. A proposed volume-related X-element fixes n=3;
intersection gives m=-1, a volumetric flow. This suggests a replenished
cooling medium, not a validated manufacturing process. For steady sensible
heat transfer with known net heat load Qdot, density rho, heat capacity cp
and allowed coolant temperature rise dT, the SI balance is
`flow = Qdot/(rho*cp*dT)`. Account for geometry, heat transfer, pumping, latent
heat and safety separately. A historical heuristic involving flame energy,
volume, heat capacity and viscosity is not a heat-transfer law and must not
set operating conditions. Use standard physics and independently measured
parameters before any quantitative optimization.

For comparable nonnegative measures with nonzero denominator, an optional
X-element contribution index is `eta_X = D/(Y_K+D)`, where Y_K measures
intensification of the useful tool state and D the additional corrective
contribution. Lower eta_X means less additional corrective action; it is not
thermodynamic efficiency. Do not compare unrelated problems without a common
normalization. Use Lagrange/KKT methods only for a valid objective, constraints
and regularity assumptions.

## 5. Deliver and verify

Use these sections in the user's language: problem and UE; AC and mirrored TC
(tool/product, chosen state); PC; OZ/OT/SFR and X-element; separation and IFR;
2-4 distinct mechanisms; comparison with baseline; risks and validation;
transition model or LT exploration only where relevant. Include measurable
acceptance criteria for BOTH conflicting requirements, a control/baseline, a
test protocol, disconfirming evidence, uncertainty and next decision. Make
clear which statements are facts, assumptions, derived model predictions and
untested hypotheses. Do not claim a resolved contradiction or experimental
success without evidence. Do not invent exact matrix cells, patents, sources,
measurements or numerical results.
