# Algorithmic complexity gate

The default gate refuses VERIFIED when a changed, supported source path contains a
high-growth witness that has not been resolved. It reports NOT VERIFIED rather than
claiming a mathematical proof of exponential complexity. Functional tests remain
independent and cannot resolve this obligation.

## Detection and boundaries

* Python: the built-in AST pass runs in fast, deep, cache and Ruff-unavailable
  paths. It separates exclusive if/conditional paths, recognizes multiple direct
  recursive calls with additive progress or fixed-length slicing, repeated recursive
  calls in loops, coupled dimensions, and consumed exponential ranges or selected
  itertools enumerators. Creating a lazy iterator or calculating a power alone is
  not a high-growth witness. A memoization annotation is not a proof of a bounded
  cache state space.
* Python interprocedural: a bounded graph of (function, formal parameter) nodes
  follows explicitly resolved local functions, same-class methods, simple aliases
  and project imports. Identity, additive-progress and constant floor-division edges form SCCs; two
  compatible calls on an execution path inside an additive cycle require review.
  The witness records related files and parameter identities. Context scans
  tracked and unignored Python files (128 files / 4 MiB), prioritizing changed
  inputs. Partial context is explicitly reported, not a proof of absence.
* Rust: ast-grep witnesses cover direct additive branching in sum expressions and
  exponential bit-mask or integer-power loop bounds, and additive recursive
  assignments in the same statement block. Existing bounded Rust call-path
  analysis remains independent.
* C, C++, Go, Java, Kotlin, JavaScript and TypeScript: parsed direct additive
  recursion witnesses in named functions/methods. C/C++, Go, Java and JS/TS also
  have explicit bit-mask loop witnesses. Missing structural analyzer evidence on
  a changed covered non-Python source file blocks verification. These patterns
  are intentionally limited; no arbitrary-language complexity proof is claimed.
* These are conservative, explicitly scoped witnesses. Absence of a witness does
  not prove a complexity bound. Unresolved mutual recursion, dynamic dispatch, macro
  expansion, arbitrary library internals, all-language coverage, termination and
  general recurrences remain outside the guarantee. Some legitimate bounded or
  short-circuit paths can require review. No automatic rewrite is applied.

Each witness has a file, site, dimension, family and identifier. The gate promotes
Standard to Performance and retains the original baseline. Removing the witness
and passing the normal functional/invariant checks may resolve it.

## Intentional bounded workloads

For an unavoidable high-growth witness, an operator may approve an exact existing
algorithmic check with the additional field:

    "complexityReview": {
      "kind": "bounded-workload",
      "maxInput": 8192,
      "reason": "Specific reviewed deployment workload and its assumptions",
      "capCheck": "request size limit",
      "capInvariants": ["tests/test_limit.py::test_accept_8192", "tests/test_limit.py::test_reject_8193"]
    }

This is additional to the exact finding ID, file scope, dimension and the frozen
native performance contract. It requires confirmation evidence at every approved
coordinate (at least four increasing positive integers), a fourfold or greater span ending at maxInput, all approved
distributions, independent dimension variation, correct outputs and a declared
growth ratio no greater than the cubic envelope of the span. The metric must be
instructions, CPU time or wall time, with an additional verified absolute budget
at the maximum coordinate in every distribution. A memory-only measurement is
not evidence of acceptable work. An ordinary scaling pass, an exit-zero command
or exploration data cannot discharge the risk. A coupled-dimensional witness or
multi-axis contract cannot be discharged by the one-axis review; use the independently validated multi-axis review described below.

`capCheck` names a separate approved `invariant` check covering every risk file.
List its exact test IDs in `capInvariants`: one must verify correct behavior at
`maxInput`, another rejection at `maxInput + 1`. The operator reviews their
assertions; the gate requires each ID to have passed exactly once. A legacy
review without cap evidence remains readable, but the finding is NOT VERIFIED.
Acceptance covers only the tested workload, not asymptotic complexity.

## Symbolic work recurrences (Python)

The native analyzer additionally emits `complexity_models` for direct recursive functions, including explicit UNSUPPORTED records. A restricted AST extractor requires one integer input, a returning constant threshold base case, uncached direct recursion, scalar operations and complete range(n) loops. It builds positive recurrences with additive or floor-dividing subproblem sizes, polynomial multiplicities and polynomial local toll. The solver uses exact rational comparisons for Master/Akra-Bazzi cases; additive branching and factorial models have explicit derivations. Mixed shrinking models retain a mandatory superpolynomial-risk obligation without claiming an exact order. For example, n-fold calls to f(n-1) give Theta(n!), and two calls to f(n//2) with a linear toll give Theta(n log n).

These are conditional solutions of a normalized work model, not proven Python execution time, bit complexity, memory use or termination of arbitrary code. Unsupported constructs are reported and never used as positive evidence. Only high-growth models create or enrich mandatory risk witnesses. Existing structural checks remain independent; a cheap symbolic model cannot waive a separate risk or functional check. The model scan runs in normal, deep, cache, Ruff-unavailable and stdin paths. It does not execute candidate code. General CFG, cross-language symbolic extraction, and proof of arbitrary memoized-state cardinality and runtime caps remain future obligations.

An operator can opt into stricter coverage for exact Python paths in the pinned engineering policy: `"complexityStrictPaths": ["src/solver.py"]`. For changed selected files the gate additionally refuses incomplete bounded project context, missing symbolic scan metadata or unsupported direct recursive models. This does not certify unresolved dynamic dispatch or nonrecursive functions; it is a limited coverage requirement, separate from the mandatory high-growth check. Default policy continues to block detected growth risks without rejecting every unsupported source construct across a large repository.

## State cardinality and spatial growth

The symbolic pass also recognizes a deliberately narrow unbounded functools cache model: explicitly imported, uniquely bound standard cache or lru_cache(maxsize=None), 1–4 fixed positional nonnegative integer dimensions, a returning per-axis base guard, and scalar addition/subtraction of strictly componentwise decreasing recursive calls. For one serial cold-cache invocation, the reachable keys are a subset of the Cartesian product of the initial integer intervals. A decreasing sum proves a finite recursion DAG. The analyzer records an upper bound on distinct keys, stack frames and scalar work; only the exact corresponding direct branching witness is resolved. No cache annotation alone, finite LRU, free name, growing key, unmodeled import, mutation, recursive multiplication or ambiguous binding qualifies. External cache lifetime, eviction, concurrency, Python recursion limits and actual integer byte sizes remain distinct obligations. A valid conditional model is not a functional PASS.

Sequential scalar recurrence models now also report the upper bound on stack frames. Materialized exponential literal sequence repetition, explicit bytearray allocation, full list/tuple/sorted enumeration, and direct sequence doubling in input-sized loops emit independent storage risks. Storage exceptions require both work and peak-RSS growth/absolute measurements. A streaming iterator or arithmetic power alone is not an allocation proof. Output cardinality, aliasing and allocation sizes outside these witnesses remain unverified.

An optional `complexityReview.kind = "bounded-multi-axis"` supports 2–3 exact input axes with `maxInputs`, operator reason, a named `capCheck` and exact `capInvariants`. Each axis must have four or more increasing coordinates over a fourfold span; every Cartesian point and approved distribution needs confirmation data and an absolute resource bound, and every independently varied axis slice needs a declared and verified growth limit. A separately approved invariant command must pass each named cap test exactly once on the final candidate and cover every risk file. A single-axis receipt cannot clear coupled growth. This is measured finite-domain acceptance with operator-attested boundary tests, not a proof of all untested inputs or arbitrary runtime cap implementations. Existing one-axis policy remains compatible.

## Holdout and operational limits

The independent fixture runner `python3 tests/complexity_holdout.py` reports per-language TP/TN/FP/FN for a fixed positive/negative corpus and measures elapsed time and peak traced allocations for increasingly large synthetic Python function sets. It fails on a missed expected witness or an unexpected mandatory risk. The counts describe these fixtures only; timings are observational, not proof of detector asymptotics. Graph reports expose counts of unresolved calls and unsupported argument mappings; they do not imply external calls are analyzed. Added structural witnesses include Rust two-argument forward/backward recursion and direct loop-amplified recursion, JS/TS power-bound loops and Kotlin bit-mask iteration. Arbitrary methods, control flow, call dispatch, allocation lifetimes and general symbolic extraction in non-Python languages remain incomplete.

Additional native structural witnesses cover consumed Rust itertools permutations, C++ next_permutation loops, and explicit exponential JS/TS arrays and Go slices. These are potential-risk patterns with fixed-width and library semantics caveats, not proof of arbitrary source-language costs.

For reproducible experiment design, `dl-scale-plan <proposal-input.json>` accepts explicit max_inputs, distributions, implementation, positive resource budgets and per-axis growth exponents (0–3). It generates a four-point-per-axis full Cartesian proposal, absolute and per-slice growth limits; it rejects a design exceeding the existing 128-point budget. The output is PROPOSAL_ONLY, never a runnable or approved contract: a real generator, oracle, executable, run limits and independent cap tests still require operator review.

For Python input-cap invariants, approve an explicit verbose pytest command (for example `python3 -m pytest -vv tests/test_bounds.py`) and exact node IDs. The named test run must match the successful summary count; quiet count-only output cannot supply invariant evidence. The test corpus includes a real command that tests the maximum point and independently rejects each above-cap input.
