# Deadlion TRIZ

An English, standalone TRIZ (Theory of Inventive Problem Solving) skill for
engineering, product, scientific and business contradictions. Distributed
through the same Deadlion Studio Marketplace as the core engineering plugin,
but independently installable, upgradable and removable.

## Install

### Oh My Pi (OMP)

Register the Marketplace once if it is not already registered:

```sh
omp plugin marketplace add VolkovIlia/deadlion-studio
```

Install and confirm discovery:

```sh
omp plugin install --scope user deadlion-triz@deadlion-studio
omp plugin list
omp skill list
```

For project-only use, replace `--scope user` with `--scope project` and
run the command from the target project. Restart OMP after installing or
upgrading. The skill list should contain `triz-inventive-solver`.

Use a normal prompt describing a difficult trade-off, or invoke explicitly:

```text
/skill:triz-inventive-solver How can a production line increase throughput without increasing defect rates?
```

Upgrade and remove:

```sh
omp plugin marketplace update deadlion-studio
omp plugin upgrade deadlion-triz@deadlion-studio
omp plugin uninstall deadlion-triz@deadlion-studio
```

For local development, from a checkout of this repository:

```sh
omp plugin link ./plugins/deadlion-triz
omp skill list
```

Remove the development link with `omp plugin uninstall deadlion-triz` before
switching to a Marketplace installation. Do not install the same skill twice.

### Claude Code

```text
/plugin marketplace add VolkovIlia/deadlion-studio
/plugin install deadlion-triz@deadlion-studio
/deadlion-triz:triz-inventive-solver Find a mechanism that removes this trade-off.
```

If the Marketplace is registered already, skip the first command.

## What it does

1. Establish the problem, evidence, undesirable effect, main useful function
   and constraints.
2. Refine administrative, technical and physical contradictions and formulate
   the Ideal Final Result.
3. Identify operational zones, operational time, substance-field resources
   and possible X-elements.
4. Generate distinct mechanisms using separation principles and Altshuller's
   40 inventive principles.
5. Optionally explore a cusp catastrophe model or Bartini's LT dimensional
   heuristic when the assumptions apply.
6. Compare candidates by ideality, feasibility, risk and falsifiable
   validation criteria.

The skill contains [the main workflow](skills/triz-inventive-solver/SKILL.md)
and four packaged references:

- [ARIZ algorithm](skills/triz-inventive-solver/references/ariz-algorithm.md)
- [Contradiction principles](skills/triz-inventive-solver/references/contradiction-principles.md)
- [Catastrophe model](skills/triz-inventive-solver/references/catastrophe-model.md)
- [Bartini LT basis](skills/triz-inventive-solver/references/bartini-lt-basis.md)

All canonical materials are English; responses can follow the requested
language. No hooks, background processes, additional runtime dependencies,
API keys beyond the host's own model access, privileged permissions or core
Deadlion installation are required. The host agent needs permission to read
the skill and its references.
The workflow is ARIZ-inspired, not a complete implementation of ARIZ-85C.
It does not guarantee an invention or a proof of feasibility. The catastrophe
and LT models are optional exploratory methods, not automatic predictors.
Numerical or safety-critical claims require independent evidence.

## Verification and versioning

Deadlion TRIZ has its own semantic version in its Marketplace entry,
Claude Code manifest and package manifest. Repository releases distribute
both plugins using the Deadlion Studio release tag. CI validates the
English materials, manifest consistency and local Marketplace installation,
skill discovery, upgrade and removal with native OMP.
