forge-stamp: issue=6338 contract=b99c09f268d1
### Approach
Deterministic, best-effort additions next to the existing mechanisms; defaults unchanged.

### Changes
- bin/lean/lane-digest.mjs (new): digest builder/writer beside the run log (`<owner>__<repo>__<n>.digest.json`).
- bin/lean/lean.mjs: digest written in finishOnce; FORGE:IMPLEMENTATION re-rendered after each base sync.
- bin/lean/context.mjs: one bounded recall-index build when missing.
- bin/lean/issuewatch.mjs: `trust_authors` watch key.
- bin/lean/issuewatch-parity.mjs: dead-heartbeat limit capped at 29 min.
- Tests for each; devdocs/decisions/observability-gaps-6338.md (freshness check).

### Acceptance Criteria Status
- R1 ✅ not-applicable (fd_metrics.py is not in this repo)
- R2 ✅ bin/lean/lane-digest.mjs, lean.mjs finishOnce
- R3 ✅ bin/lean/context.mjs recallStatus
- R4 ✅ bin/lean/lean.mjs after T.baseSync
- R5 ✅ bin/lean/issuewatch-parity.mjs HEARTBEAT_DEAD_MAX_MS
- R6 ✅ bin/lean/issuewatch.mjs trust_authors
- R7 ✅ tests in the five test files
- R8, R9 ✅ out of band: instrumentation (digest, 29 min cap) shipped; measured by the next fd-introspect run

### Verification
- V1 (four test files): 125 pass, 0 fail. V2 (lean.test.mjs filtered): 77 pass. V3 and G1: 70 pass.
- I did not run the new tests against the pre-change code; each asserts behaviour that did not exist before (no `trust_authors`, no digest, no cap, no build call).
- conformance check: PASS.

### Notes
- Recall build runs only for the default index path and is skipped when io.buildIndex is absent and the index path is custom.
- The digest dir honours FORGE_RUNS_DIR. No formatter is configured in the repo.

### Sibling-list check
- lane-digest is not a member of any flagged test list (batch, checks, conformance, context, execution.e2e, execution, fixround, guardgate, ledger, release-mergeback); recorded in result.json not_members.
