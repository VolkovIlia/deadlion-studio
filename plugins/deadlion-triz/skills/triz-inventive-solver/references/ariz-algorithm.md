# ARIZ: Detailed Inventive Problem-Solving Workflow

Read this reference before analyzing the first problem. It describes
formulation rules, substance-field analysis and contradiction resolution.
The workflow is an abbreviated ARIZ-inspired method, not the complete
historical ARIZ-85C procedure.

## What makes a problem inventive?

Unlike a well-posed mathematical exercise, an inventive problem can contain
irrelevant information, lack necessary data, and admit several valid answers.
ARIZ directs the search: abstract the concrete problem into a verbal
physical/dialectical model, solve the abstract conflict using standard
operations, and translate the result back into the original system. Different
solvers may obtain different solutions by selecting different contradictory
elements. This does not imply that every problem is solvable.

## Chain of increasingly sharp contradictions

~~~text
AC → TC → PC → IFR → solution
~~~

Each stage makes the conflict more specific. Intensification is not adding
complexity; it means isolating mutually exclusive properties at the point
where the conflict arises.

### 1. AC — Administrative (surface) contradiction

There is a need for a solution, but no known way to achieve it. Express the
problem through a concrete **undesirable effect (UE)** to be eliminated.

*Example:* Comfortable rush-hour transportation is needed, but crowding and
traffic congestion are undesirable effects.

### 2. TC — Technical (deeper) contradiction, or conflict between requirements

Improving one property or subsystem worsens another. Write **two mirrored
states** of the **tool ↔ product** pair. The tool acts (or fails to act) on
the product, producing useful and harmful effects.

- **TC-1:** in tool state S1, the useful action exists, but so does the harmful
  action.
- **TC-2:** in tool state S2, the harmful action disappears, but so does the
  useful action.

*Example (tool = bus; product = passengers and surrounding traffic):*

- TC-1: a large, comfortable bus carries many passengers (benefit) but has
  poor maneuverability and impedes surrounding traffic (harm).
- TC-2: a small, maneuverable bus does not impede traffic as much (less harm)
  but carries fewer passengers (lost benefit).

The product can comprise two targets (passengers and traffic) or one target
(a moving bus transports passengers but prevents boarding; a stationary bus
permits boarding but does not transport them).

**TC diagram:** represent the tool and product as nodes; use a smooth line for
a useful action and a wavy line for a harmful action. Label the tool state.

**Select a state.** Identify the UE to remove and select the state preserving
the **main useful function**. The OR decision narrows the problem. Then
intensify the selected useful property to the limit allowed by the constraints
(the largest, hottest or fastest admissible state). This is related to ARIZ
step 1.5. Mathematically, it can be viewed as selecting the direction or sign of
the unknown X before determining its value; this is an analogy, not a proof.

### 3. Find the X-element among available resources

The **X-element** is an unknown change: a new component, a change of state in
an existing component, or a change in its environment. It must:

- Preserve the selected TC's useful action.
- Eliminate or prevent the harmful action.

Search among:

- **SFR (substance-field resources).** Substances are the system's elements;
  fields are their interactions. Examples include mechanical, thermal,
  chemical, electrical and magnetic fields. Mechanical interactions include
  pressure, friction, centrifugal effects, buoyancy and gravity.
- **OZ (operational zone).** The spatial resource: where the conflict and
  X-element must occur, including position, shape and geometry.
- **OT (operational time).** The temporal resource: before, during or after
  the conflict.

Prefer inexpensive, existing resources. An ideal X-element consumes almost
no additional resources.

### Substance-field analysis (Su-Field)

A minimal functional model consists of two substances and an interacting field
(S1 — F — S2). Examples: the Sun heats Earth (Sun — thermal interaction —
Earth); a bus transports a passenger (bus — mechanical/contact interaction —
passenger). Such a model can reveal an incomplete interaction, a harmful
field, or a place to insert the X-element. A business analogue is
**element-field analysis**: the nodes are actors, assets or processes, and the
field represents their interaction.

### 4. PC — Physical (intensified) contradiction

Require **two opposing properties** of the X-element in the operational zone.
While a TC describes what the element *does* (verbs), a PC describes what it
*is* (adjectives or participles): light/heavy, hot/cold, rigid/flexible,
transparent/opaque, permeable/impermeable, present/absent.

Use two genuinely opposing properties to sharpen the conflict.

**Resolution methods:**

- **Separation in space:** one part of the OZ has A, another B. Example:
  a flexible central articulation and rigid passenger sections in an
  articulated bus.
- **Separation in time:** first A, then B. Example: a bus is stationary
  during boarding and mobile while transporting passengers.
- **Separation in structure or relations:** the whole has A and the parts
  have B, or vice versa.
- **Transition to the supersystem or subsystem.**
- **Separation by condition:** under condition C the element has A, otherwise B.
- **Physical, chemical or geometric effect:** phase transition, thermal
  expansion, capillarity, shape memory and similar mechanisms.

### 5. IFR — Ideal Final Result

State the ideal:

**The X-element itself removes the harmful action during the OT within the
OZ, preserving the useful action, without added system complexity or cost.**

~~~text
Ideality = sum(useful outcomes) / [sum(costs) + sum(harmful outcomes)]
~~~

When comparing solutions numerically, define common normalized scales or
weights; do not add unlike physical units. The expression otherwise serves
as a qualitative ideality heuristic.

Move toward the ideal: the function is delivered as though its supporting
machine did not exist. The smaller the additional resource burden of the
X-element, the closer the solution is to the ideal.

### 6. Solution

Translate the X-element back into the concrete problem and describe a feasible
mechanism. The method generates a qualitative direction or solution class;
specific materials, operating conditions and quantities must be chosen and
verified separately. Define a baseline and a test that can distinguish a real
resolution from a disguised compromise.

## Self-check

- [ ] Is the UE a concrete deficiency rather than "make it better"?
- [ ] Is the TC written in two mirrored tool/product states?
- [ ] Is the state preserving the main useful function selected and intensified within constraints?
- [ ] Are OZ, OT and SFR identified? Does the X-element reuse inexpensive available resources?
- [ ] Does the PC specify two opposing properties and a resolution method?
- [ ] Does the mechanism resolve both relevant properties rather than merely trade them off?
- [ ] Are two to four genuinely different solution mechanisms considered where justified?
- [ ] Are assumptions, practical limits and falsifiable validation criteria stated?
