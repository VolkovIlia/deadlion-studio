# Native growth witnesses: scope and fixed controls

A finding is a reason to **measure**, not a proof of asymptotic cost. `native_growth_coverage.status: PARTIAL` applies even to a clean scan. An unmet work or memory obligation is **NOT VERIFIED**; a clean AST scan cannot discharge it.

| Family | What the parsed witness establishes | What it does not establish |
|---|---|---|
| Branching recursion | A direct, same-spelling unary call twice in one additive expression, or two adjacent call statements directly in the function body. Both arguments use the named formal and positive integer offsets. Separated statements must decrease it. | Interprocedural recursion, method/overload resolution, closures, memoization, arbitrary multi-statement reachability, or termination. A local with a different name is not the formal. |
| Consumed powerset | A counted loop from zero to an explicit `1 << n` bound (Kotlin `1 shl n`; JS/TS also `2 ** n`). The witness is iteration, not construction of a bound or iterator. | General consumption of generators or hidden bounds. A syntactic early exit makes the shape inconclusive, even if a particular branch would enumerate every mask. |
| Consumed permutation | A counted loop over the remaining prefix invokes its enclosing function on `n - 1` as a direct statement in the braced loop body. This gives `n` choices at each level under the source-level recurrence. C++ also has the existing `while (std::next_permutation(...))` witness. | It does not require or resolve a helper named `permute`, nor prove the choices are unique. Collection filtering, dynamic dispatch, early exits, conditional recursive calls and fixed one-choice loops are not evidence for this recurrence. |
| Exponential allocation | A power-sized backing-store request: C/C++ `malloc`/`calloc`, C++ `new T[]`, Java `new T[]`, Kotlin primitive arrays, Go slice length or capacity, JS/TS typed arrays, `ArrayBuffer` or `Array.from({length: 2 ** n})`. The finding requests memory **and** work evidence. | One lazy view/iterator, a scalar upper bound or a linear allocation is not an exponential backing store. Sparse JS `Array(n)` is not assumed to materialize `n` slots. |

These shapes are intraprocedural. The models assume the named target and argument retain their meanings and that widths/counters are not overwritten or truncated; they do not prove runtime dispatch, side effects, machine shift semantics, available memory, input caps or a general CFG. For counted loops the matcher conservatively excludes explicit jumps such as break/return, including those in nested bodies. For remaining-choice recursion it also requires the loop to be directly in the function body. C++ methods with qualified names, Go receivers, destructured or default parameters and other unsupported syntax can be missed. Check externally enforced limits and measure on the admitted domain.

## Fixed corpus results

`tests/native_growth_cases.py` is independent of the original holdout. There are 98 fragments: for **each language**, branch has 1 positive and 4 negatives; the other three families have 1 positive and 2 negatives each. Labels were assigned before implementing the rules. The cases share algorithm shapes across languages; they are not 98 independently sampled programs. A positive requires the matching operation and input dimension (`resource: memory` for allocation); *any* review-required finding on a negative counts as a false positive.

Cells show **FP/FN before → after** (`0e9d56a` versus the candidate), using real `dl-analyze --json` output. The candidate matrix was also verified with ast-grep 0.51.3.

| Language | Branch | Powerset | Permutation | Allocation |
|---|---|---|---|---|
| C | 1/1 → 0/0 | 1/0 → 0/0 | 0/1 → 0/0 | 0/1 → 0/0 |
| C++ | 1/1 → 0/0 | 1/0 → 0/0 | 0/1 → 0/0 | 0/1 → 0/0 |
| Go | 1/1 → 0/0 | 1/0 → 0/0 | 0/1 → 0/0 | 0/1 → 0/0 |
| Java | 1/1 → 0/0 | 1/0 → 0/0 | 0/1 → 0/0 | 0/1 → 0/0 |
| Kotlin | 1/1 → 0/0 | 1/0 → 0/0 | 0/1 → 0/0 | 0/1 → 0/0 |
| JavaScript | 1/1 → 0/0 | 1/0 → 0/0 | 0/1 → 0/0 | 0/1 → 0/0 |
| TypeScript | 1/1 → 0/0 | 1/0 → 0/0 | 0/1 → 0/0 | 0/1 → 0/0 |

Run `python3 -m pytest -q tests/test_complexity_languages.py -k native_growth_cell`. Missing ast-grep is a failed prerequisite. The original holdout's 22 examples for these seven languages remained at 11 TP, 11 TN, 0 FP, 0 FN, separately from this matrix.

For a small scan-cost observation, the same seven files cycled through the four positive shapes with fresh function names. At **16 / 64 / 256 functions per language**, elapsed seconds were **0.18 / 0.21 / 0.33** before and **0.16 / 0.22 / 0.50** after. Peak process RSS (KiB; GNU time) was **24100 / 26048 / 35280** before and **24896 / 29724 / 55652** after. These are single-run scanner observations, including output processing and more matched sites in the candidate, not heap-allocation counts or a bound on candidate applications.
