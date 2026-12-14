---
name: triz-inventive-solver
description: "Apply TRIZ and ARIZ to hard engineering, scientific, product or business trade-offs. Resolve contradictions through the Ideal Final Result, substance-field resources, 40 inventive principles, cusp catastrophe models and Bartini LT dimensional analysis. Use for inventive solutions, development plateaus and resource-driven innovation."
---

# TRIZ / ARIZ: Inventive Problem Solver

This skill guides the search for strong solutions. Instead of negotiating a
compromise between conflicting requirements, formulate the contradiction and
resolve it so the system can deliver both desired properties. The workflow
uses an abbreviated version of Altshuller's Algorithm of Inventive Problem
Solving (ARIZ), supplemented by catastrophe theory for system transitions and
Bartini's LT dimensional basis for exploratory resource analysis. These are
methods for generating and evaluating hypotheses, not guarantees of invention.

## When to use

Activate this skill when at least one condition applies:

- A trade-off seems inevitable: improving A degrades B.
- Obvious solutions merely alleviate symptoms; a qualitatively new solution is needed.
- The problem depends on current conditions and fresh context has just been gathered.
- The system has reached a development plateau (the S-curve is flattening) and needs a discontinuous improvement.

Do not use the full workflow for a simple factual question or a direct how-to
without conflicting requirements.

## Loading the skill and its references

Use this installed skill and its bundled references as the primary source.
Resolve each reference relative to this SKILL.md, using its exact case and path.
Do not require a repository, external network, shell, or MCP server to use this
skill. Load only the references relevant to the problem. The four packaged
references are:

- `references/ariz-algorithm.md`
- `references/contradiction-principles.md`
- `references/catastrophe-model.md`
- `references/bartini-lt-basis.md`

If a reference cannot be opened, report its exact path and continue with the
core workflow and the compact fallback below. Never claim to have opened a
file, used a matrix cell, or executed a test without evidence. A fallback
analysis is not evidence that the installed references loaded successfully.

When explicitly asked to check the installed plugin, attempt to open all four
references through the host's normal skill mechanism. Report separate PASS,
FAIL, or NOT TESTED statuses for the skill and each reference, based on actual
read results. The package inventory alone does not establish runtime access.

## Workflow (follow in order)

### Step 0. Establish context

For a contemporary problem, first establish current facts from available
sources. Identify the system, interacting components or stakeholders, the
**undesirable effect (UE)**, constraints, and available resources. Distinguish
observations from assumptions and mark unavailable evidence explicitly.

### Step 1. Refine the contradiction

Follow the chain **AC → TC → PC → IFR → solution**. This is the core method.
Read [ARIZ algorithm](references/ariz-algorithm.md) before the first analysis
for formulation rules, substance-field analysis, and resolution methods.

1. **AC (administrative or surface contradiction).** "The UE must be removed,
   but it is unclear how." State the UE in one concrete sentence.
2. **TC (technical contradiction, or conflict between requirements).**
   Identify the **tool** and **product** (the object acted on), then formulate
   two mirrored states:
   - TC-1: tool state S1 provides a useful action but also creates harm.
   - TC-2: tool state S2 removes the harm but also removes the benefit.
   Select the state that preserves the main useful function and intensify it
   to its admissible extreme. This is an OR decision about which problem
   formulation to solve, not permission to violate safety or hard constraints.
3. **Resources and X-element.** Find where and when the change must appear:
   the **operational zone (OZ)**, the **operational time (OT)** before/during/after
   the conflict, and the **substance-field resources (SFR)** already present in
   the system or surroundings. The X-element is the sought change that removes
   harm without impairing the benefit. Prefer inexpensive existing resources.
4. **PC (physical or intensified contradiction).** Require two opposite
   properties of the X-element: hot/cold, rigid/flexible, present/absent,
   permeable/impermeable. Resolve the contradiction:
   - In space (property A in one part of the OZ, B in another).
   - In time (A before the conflict, B during it).
   - In structure, by condition, or by moving to a supersystem or subsystem.
   - By a physical, chemical, or geometric effect.
5. **IFR (Ideal Final Result).** Formulate the ideal: "The X-element itself
   removes the harm while preserving the benefit, without increasing system
   complexity or resource consumption." Ideality is useful outcomes divided
   by costs and harmful outcomes; move toward that limit.
6. **Solution.** Return the X-element to the concrete system and describe a
   physically or organizationally realizable mechanism. State its assumptions,
   constraints, and a discriminating test.

### Step 2. Apply inventive principles if needed

If the TC is not resolved directly, map the improving and worsening
characteristics to Altshuller's 40 inventive principles and contradiction
matrix. Read [Contradiction principles](references/contradiction-principles.md).
Do not invent matrix entries: identify a sourced cell or label the principle
selection as a heuristic.

### Step 3. Systemic and economic problems: catastrophe model

For the evolution of a firm, product, market, or process rather than an isolated
defect, consider a **cusp catastrophe** model and competing S-curves. The old and
new alternatives may occupy two stable wells separated by an unstable barrier.
Identify two candidate control parameters (an internal lever and an external
condition) and the possible threshold for rapid innovation. Read
[Catastrophe model](references/catastrophe-model.md) for conditions, warning
signs and the relationship to the technical contradiction. Use the model only
when the assumptions are plausible; do not claim a numerical transition
threshold without a fitted model and data.

### Step 4. Optional advanced engineering analysis: Bartini's LT basis

When the X-element must have a physically measurable property, explore the
conflicting properties in Bartini's unconventional length-time (L, T) basis.
Use the intersection of spatial, temporal and substance-field-resource trends
to propose a class of solution (for example, a continuously replenished volume).
Read [Bartini LT basis](references/bartini-lt-basis.md) for the dimensional
table, the resource-balance heuristic and the X-element contribution measure.
Treat dimensional relationships as hypotheses; validate them against standard
units, governing laws and measurements before using them quantitatively.

## Compact method fallback (only when reference reads fail)

The main workflow is usable without a separate reference read. The following
condensed rules preserve the essential methods, but do not replace the full
reference documents.

- ARIZ: choose the mirrored technical contradiction preserving the main useful
  function, identify S1-F-S2 (two substances and their interaction), distinguish
  useful and harmful effects, identify OZ/OT/SFR, formulate the physical
  contradiction, separate its properties, and test the X-element against the
  baseline. Ideality is a qualitative ratio of useful outcomes to costs plus
  harms; do not divide or add incompatible physical units.
- Altshuller's principles, numbered in order: 1 segmentation; 2 taking out;
  3 local quality; 4 asymmetry; 5 merging; 6 universality; 7 nested doll;
  8 anti-weight; 9 preliminary anti-action; 10 preliminary action;
  11 beforehand cushioning; 12 equipotentiality; 13 the other way round;
  14 spheroidality; 15 dynamics; 16 partial or excessive action;
  17 another dimension; 18 mechanical vibration; 19 periodic action;
  20 continuity of useful action; 21 skipping; 22 blessing in disguise;
  23 feedback; 24 intermediary; 25 self-service; 26 copying;
  27 cheap short-lived objects; 28 mechanics substitution;
  29 pneumatics and hydraulics; 30 flexible shells and thin films;
  31 porous materials; 32 color changes; 33 homogeneity;
  34 discarding and recovering; 35 parameter changes; 36 phase transitions;
  37 thermal expansion; 38 strong oxidants; 39 inert atmosphere;
  40 composite materials. Select by heuristic unless an actual verified
  contradiction-matrix cell is available. A full matrix is not bundled.
- Cusp model: for potential E = x^4/4 + a*x^2/2 + b*x, equilibria satisfy
  x^3 + a*x + b = 0. A positive 3*x^2 + a is sufficient for a strict nondegenerate local minimum; a zero value requires higher-order or local sign analysis.
  Three distinct stationary points exist when 4*a^3 + 27*b^2 < 0;
  the two outer points are minima. Folds satisfy 4*a^3 + 27*b^2 = 0
  with a < 0. Do not infer a real transition threshold without data and a
  fitted model. These equations describe a normalized illustrative model.
- Bartini LT: the dimensional convention is exploratory, not an SI physical
  law. For quantities expressed as L^r T^s, a diagonal has r+s constant;
  multiply proposed resource dimensions only as a heuristic and intersect
  the resulting diagonal with the selected spatial or temporal trend. Common
  assignments include length L, area L^2, volume L^3, velocity L T^-1,
  volumetric flow L^3 T^-1, force L^4 T^-4, pressure L^2 T^-4 and
  energy L^5 T^-4 in this convention. Derive the actual governing equations
  in standard units and validate them independently. No numerical threshold,
  optimization result, or physical feasibility follows from this heuristic alone.

## Response format

Use the following structure. The headings can follow the user's requested
language; the canonical skill and references are written in English.

~~~markdown
## Problem and undesirable effect
<One paragraph stating the UE and relevant context.>

## Contradiction
- Technical (TC): tool = …; product = …; TC-1 … / TC-2 …;
  selected state and reason …
- Physical (PC): the X-element must be <property A> AND <property B>.

## Resources
- Operational zone: … · Operational time: … · SFR: …

## Resolution and IFR
<Separation principle or effect; Ideal Final Result.>

## Solutions
1. <Strong, concrete mechanism using an available resource.>
2. <Distinct alternative using another resource or TC formulation.>
3. <Additional distinct alternative where justified.>

## Ideality, risks and validation
<Benefits versus costs and harm; assumptions; measurable acceptance criteria;
what would disprove each mechanism; limitations.>
~~~

For a business or economic system, add a **Transition model** section with
the two control parameters and conditions for a transition to the new well
when the cusp model is applicable.

## Quality principles

- **Do not present a compromise as a resolved contradiction.** A compromise
  trades one property for another. A TRIZ solution seeks both properties in
  the relevant conditions. If full resolution is unproven, say so.
- **Generate distinct solutions.** Different solvers choose different
  contradictory elements. Give two to four fundamentally different mechanisms,
  not cosmetic variations, where the evidence supports them.
- **Resources precede invention.** A strong solution reuses resources already
  available rather than adding expensive subsystems.
- **Be honest about physics and economics.** These methods identify
  directions and solution classes; verify quantities and feasibility
  separately, using current evidence when necessary.
- **Compare with the baseline.** Specify how each candidate removes the UE,
  preserves the main function, and changes costs, risk and constraints.
  Do not invent experimental results or certify an untested hypothesis.
