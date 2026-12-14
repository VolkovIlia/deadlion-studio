# Python and Rust recursion: what a finding covers

A positive label means **require growth review for the named input**. A negative label means this particular witness is absent; it does not certify termination, low cost, bounded memory, or correctness. Missing evidence for a mandatory obligation remains **NOT VERIFIED**.

## Fixed corpus

Baseline: `0e9d56a`. Each cell below is **TP / TN / FP / FN**. Labels are independent of the scanner; the Rust rows use the real `ast-grep` and `dl-analyze` metadata, not rule-name matches alone. `tests/test_complexity_graph.py` and `tests/rust_growth_cases.py` contain the new cases; the latter runs under `tests/test_complexity_languages.py`. The original `tests/complexity_holdout.py` fixtures were not edited or pooled with the new cases.

| Language and family | Controls | Baseline | Candidate |
|---|---|---:|---:|
| Python: inter-file alias | Local alias of an imported module's function returning to the caller vs acyclic helper | 0/1/0/1 | 1/1/0/0 |
| Python: mutual/mixed recursion | Additive and dividing branches together vs two halves with a downstream offset, early return, or an offset confined to a separate branch | 1/1/2/0 | 1/3/0/0 |
| Python: cache state | Growing key and eviction require review; a guarded scalar recurrence with proven key transitions does not | 2/1/0/0 | 2/1/0/0 |
| Rust: separate statements and exits | Two statement calls, including a scalar declaration between them; separated by a return, alternatives, early return or unreachable pair | 1/2/2/1 | 2/4/0/0 |
| Rust: method receiver | Separate `self` calls and additive forward `self` calls vs calls on different receivers | 0/1/0/2 | 2/1/0/0 |
| Rust: argument progression | Increasing second of three parameters vs non-formal, wrong slot, shadow, or division | 0/1/3/1 | 1/4/0/0 |
| Rust: loop | Input-bounded repeated multiargument method call vs singleton loop or unconditional break | 0/2/0/1 | 1/2/0/0 |

Both revisions on the **original holdout**: Python 4/4/0/0; Rust 3/3/0/0. These counts are observations about these examples, not estimated population accuracy.

## Detection boundaries

- **Python.** The bounded project graph joins unique explicit imports, positional/keyword arguments and simple lexical aliases. Nodes identify a formal parameter of a function; a recursive edge carries identity, an additive step (including supported slices), or floor division by an integer constant ≥2. For a mixed component, a co-executable pair must include a call on a circuit that can return with additive progress **without** a division. Two halves cannot acquire that witness just because a forwarding helper subtracts one. The suite analysis keeps at most two sites per continuing/exiting path summary; it does not enumerate all call paths.
- `python_complexity_graph_coverage` lists unresolved bindings, unsupported argument maps/transitions, truncated context and reasons. No inference from arbitrary runtime dispatch, rebinding, overloaded operators or unmodeled control flow. Lexical `self` resolution is not a whole-program class-hierarchy proof. At most 256 source files, 4 MiB of Python source, 100,000 AST nodes per file, 8,192 parameter vertices, 32,768 call edges and the existing 2,000,000 work caps for graph construction and witness traversal. An over-limit **required** input or graph fails analysis; dropping optional context is reported, not proof of absence.
- The existing cache proof applies only to its recognized guarded recurrence and state transitions. It bounds entries/frames under model assumptions, not bytes, integer arithmetic cost, or every possible argument. An evicting cache, a growing history key or `@cache` by itself does not discharge the review.
- **Rust.** `ast-grep` checks the enclosing function and parsed expression/statement/range shapes. The scanner joins captured formal and actual lists by position. The same direct free function or `self` method must receive a positive integer offset of the same formal slot at both sites. Supported sites: the two operands of a sum; two sibling direct call statements or `let` initializers (simple scalar `let` declarations may intervene); a single call statement in a `for … in 0..parameter` body. Direct unconditional exits interrupt the witness. A parameter-bounded loop is a review hypothesis, **not** evidence that the bound is reached. No general CFG, macro expansion, trait resolution, aliased calls, measured cache bound or proof over other loop shapes. `rust_recursion_coverage` identifies the scope even on a clean scan.

## Detector cost on identical generated sources

Linux x86-64, CPython 3.14.8, `ast-grep` 0.51.3. Times are medians of three scans; traced byte peaks are maxima across those scans. Each pair used the same source bytes and checked all expected output symbols/counts. No application code was run. Concurrent host load and allocator behavior matter; none of these observations is a bound on runtime or memory.

| Language | Functions (source bytes) | Baseline → candidate, ms | Baseline → candidate, peak Python traced bytes | ast-grep child peak RSS, KiB |
|---|---:|---:|---:|---:|
| Python | 16 (881) | 36.40 → 38.94 | 425402 → 432298 | — |
| Python | 64 (3617) | 150.96 → 153.68 | 1723082 → 1731850 | — |
| Python | 256 (15029) | 646.45 → 630.64 | 7429786 → 7429946 | — |
| Rust | 16 (1217) | 45.73 → 67.20 | 388189 → 542206 | 23244 → 24168 |
| Rust | 64 (4961) | 64.51 → 108.32 | 1568461 → 1529710 | 25796 → 25164 |
| Rust | 256 (20405) | 193.82 → 277.34 | 6304980 → 5529250 | 38264 → 34096 |

Python uses the unmodified `tests/complexity_holdout.py:detector_scaling` corpus: direct-recursion findings, graph pass, symbolic models. Warm these three Python APIs once with a single guarded two-call recurrence before timing each checkout. Rust uses the production `structural` scanner (including the subprocess) over same-block calls. For each checkout and size, run `python3 tests/complexity_rust_scaling.py <checkout> <16|64|256>` in a fresh process. The Rust candidate took longer at all three sizes in this run. Python tracing in that harness measures the adapter's Python allocations; Linux child RSS is a separate observation, not a native allocation count or a work metric.

Final campaign verification keeps analyzer input batches at 128 Python files / 4 MiB without changing the project graph's existing context cap. A truncated or missing project context is NOT VERIFIED at the final gate: independent local scans are not evidence that cross-batch recursion was checked. Unsupported dynamic resolution remains explicitly documented rather than treated as a resource-limit failure.
