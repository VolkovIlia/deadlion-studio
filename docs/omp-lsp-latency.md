# LSP diagnostic latency (#65)

OMP 19.5.0 starts its native timeout after awaiting earlier dependent calls
(`packages/coding-agent/src/lsp/tool.ts`, `execute`). A build in the same
batch can therefore delay even a single diagnostic past the requested timeout.
The timeout is not an end-to-end wall-clock SLA for that native tool. Run
diagnostics in a separate batch after the build; serializing files within the
same batch alone cannot remove the dependency. This upstream behavior is
not changed by this plugin.

Deadlion-owned native calls now have independent, bounded wall-clock waits.
Calls that ignore cancellation keep their workspace slot until they settle:
later requests cannot amplify the stalled call. A late result cannot become
evidence. Hook-side whole-tree observation is opportunistic and non-queued,
with a 500 ms budget per snapshot. An unavailable binding is not a green
diagnostic, and the final gate retains the full verification path.

The real Android checkout and OMP process from the report are not available
in CI. A controlled uncooperative-host regression checks the plugin's own
deadline, contention, cancellation and late-result behavior. Compare native
OMP with/without Deadlion under the original build load before claiming the
upstream symptom is fully resolved.

The native `earlierCalls`-before-timeout ordering was also confirmed in the official OMP v19.6.1 source (`packages/coding-agent/src/lsp/tool.ts:415–431`, checked 2026-12-14). Merely upgrading from 19.5.0 does not eliminate this specific ordering gap.
