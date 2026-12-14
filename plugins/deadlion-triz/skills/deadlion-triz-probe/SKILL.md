---
name: deadlion-triz-probe
description: "Use only for an explicit Deadlion TRIZ runtime transport probe or health check."
---

# Minimal runtime probe

`DLTRIZ-4111-PROBE-4D7B`

Report this marker only after a successful installed-skill read of this exact file in this session. A source/archive read is not runtime evidence. Independently attempt `references/probe.txt` and the new `deadlion-triz-core` skill using exact locators returned by the current host. With `skills.read`, use its `package` and `resource` arguments; never substitute a legacy URI or an unsupported argument. In Oh My Pi, discover the installed skill with `omp skill list --json`, then use `read({"path":"skill://deadlion-triz-probe:raw"})` or `omp read skill://deadlion-triz-probe:raw`; the reference is `skill://deadlion-triz-probe/references/probe.txt:raw`. Record that native reader as `omp.read` on the executor surface. Classify a rejected or aborted invocation as NOT_TESTED, and keep cloud and executor evidence separate. Preserve actual errors. Never recurse or claim a PASS from memory.
