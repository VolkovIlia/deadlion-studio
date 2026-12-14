# Deadlion TRIZ

An English, standalone TRIZ (Theory of Inventive Problem Solving) plugin for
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
upgrading. The skill list should contain `deadlion-triz-core`, the primary
entry point, plus the four diagnostic and compatibility skills listed below.

Use a normal prompt describing a difficult trade-off, or invoke explicitly:

```text
/skill:deadlion-triz-core How can a production line increase throughput without increasing defect rates?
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

OMP reads the standard root `plugin.json` and the packaged Agent Skills. Its
native reader works without a ChatGPT connector or model request:

```sh
omp read skill://deadlion-triz-core:raw
omp read skill://deadlion-triz-probe/references/probe.txt:raw
```

The model-facing equivalent is `read({"path":"skill://deadlion-triz-core:raw"})`.
Use the names returned by `omp skill list --json`; `:raw` preserves the full
file for verification. The healthcheck records these reads as `omp.read` on
the executor surface, separately from direct filesystem reads.

OMP lists all five skills by default. It does not interpret the ChatGPT
invocation policy in `agents/openai.yaml`. To keep only the core in automatic
selection, optionally add the following to the existing OMP profile's
`config.yml`:

```yaml
skills:
  manualSkills:
    - deadlion-triz-probe
    - deadlion-triz-healthcheck
    - deadlion-triz-solver
    - triz-inventive-solver
```

Explicit `/skill:<name>` invocation and native resource reads remain available.
Do not add `hide` or `disable-model-invocation` to these skills' frontmatter:
OMP's standard Agent Plugins loader uses a closed frontmatter schema.

### Claude Code

```text
/plugin marketplace add VolkovIlia/deadlion-studio
/plugin install deadlion-triz@deadlion-studio
/deadlion-triz:deadlion-triz-core Find a mechanism that removes this trade-off.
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

The [self-contained core](skills/deadlion-triz-core/SKILL.md) contains the
complete primary workflow and needs no optional reference, network, shell or
secondary skill for ordinary problem solving.

| Skill | Purpose |
| --- | --- |
| `deadlion-triz-core` | Primary TRIZ/ARIZ problem-solving workflow |
| `deadlion-triz-healthcheck` | Explicit installed-plugin diagnosis and evidence classification |
| `deadlion-triz-probe` | Minimal skill/reference read probe |
| `deadlion-triz-solver` | Compatibility entry point with expanded method reference |
| `triz-inventive-solver` | Original entry point, retained with its detailed references |

The compatibility material includes:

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
standard `plugin.json`, Codex and Claude Code manifests, and package manifest.
Version 4.1.11 brings the verified 4.1.10 ChatGPT skill package into this
repository and adds native OMP reader support to its diagnostic protocol.
The core Deadlion plugin has an independent version. GitHub Marketplace
updates use the catalog on the default branch; repository release archives
can include both plugins under the Deadlion Studio release tag.

Request diagnosis explicitly:

```text
/skill:deadlion-triz-healthcheck Check the installed plugin and its references.
```

The healthcheck distinguishes actual installed reads from source inspection,
compares runtime identity with independent source, requires a control from a
different plugin in the same reader context, and separately evaluates solver
behavior and mathematical fixtures. Its Python classifier consumes recorded
observations; it does not call host APIs or prove that supplied observations
are true. Missing evidence remains `NOT_TESTED`, not a fabricated success.

CI validates English materials, all manifests, packaged resources and the
classifier's positive and negative cases. The native OMP lifecycle test covers
all five skills, raw skill/reference reads, optional manual-only selection,
user/project isolation, upgrade, removal and local linking. It runs inside
the existing Marketplace-upgrade scenario for the latest stable OMP and the
retained compatibility versions; no model API key is needed.
