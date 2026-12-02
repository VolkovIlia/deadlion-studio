# Forward compatibility with oh-my-pi

Deadlion integrates with the agent runtime at can1357/oh-my-pi, not OpenMP.
A version string is inventory and receipt metadata, never an allowlist for API
features. Lifecycle API presence is checked in the active session; presence is
not itself end-to-end verification. Native Rust diagnostics require all
necessary exported functions and observable client state, a complete report,
matching document version, canonical workspace, loaded crate, server-side
text, idle progress and an advancing request identity. Missing or changed API
contracts remain INCONCLUSIVE. An older host may still report a negative Rust
diagnostic via its native summary tool; it cannot certify a clean document
from a summary. Positive Rust receipts are bound to the observed host version
and adapter schema. OMP upgrades preserve task identity, baseline, and earlier
receipts, but invalidate cached semantic evidence for fresh observation.

CI discovers the official latest stable release once per workflow from GitHub,
requires the exact official asset URL and SHA-256 digest, pins those values
for every matrix job, and verifies the binary and reported version before
execution. Historical pinned releases remain regression controls; the latest
stable release always receives the entire live suite, including Rust freshness,
storage recovery and extended contract recovery. Daily scheduled CI exercises
only the latest stable version; push/PR CI includes the legacy controls.
A missing release digest or broken required interface fails the relevant
verification, rather than silently skipping the new version. This is automatic
forward qualification, not a guarantee of compatibility with arbitrary future
breaking API changes.
