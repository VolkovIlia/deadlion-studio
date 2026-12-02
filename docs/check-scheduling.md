# Scheduled campaign checks

An initial operator-approved engineering policy may declare a functional or invariant
check with `eligibleFrom: "T2"`. It still requires a normal scope, argv and all
existing evidence requirements. A scheduled check is not executed during the original
baseline capture, nor during an earlier milestone, even when a shared boundary
would otherwise select every component. Starting at the named milestone and its
descendants (or after it is completed), ordinary scope-based selection resumes.
An explicit required check cannot precede or be independent of its declared
prerequisite in the approved DAG. Unknown milestone IDs, ineligible explicit
requirements and mismatched split-suite schedules fail preflight. Existing
unscheduled policies retain their behavior. The final cumulative gate executes the
entire approved suite including every scheduled check. Ordinary non-campaign
verification also executes all checks.

This does not authorize an inactive policy, change protected inputs, grant a
candidate-written oracle special trust, or waive required functional coverage and
invariants. For example, an initially approved Cargo command may target a test
introduced in T2. A future executable/script that introduces or changes pinned
verification inputs still goes through the normal input approval rules.
