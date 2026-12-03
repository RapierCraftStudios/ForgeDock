forge-stamp: issue=6497 contract=c19b675b2eec
### Approach
Pure detector plus reuse of transferToEpic.
### Changes
- bin/lean/proddefault.mjs: detector
- bin/lean/lean.mjs: wiring after closePlan
- bin/lean/fastforward.mjs: prompt hint
- tests, devdocs/modules/lean.md
### Acceptance Criteria Status
R1-R5 ✅
### Verification
V1 passes (41 tests). New tests fail without the module.
### Notes
No env vars. No formatter configured in repo; conformance check run with full suite widened.

## Precheck rerun
spec-markers failed only in scripts/ci-local.test.sh budget/timeout cases (negative duration_ms, 5s timeout under shared-host load). This branch does not touch ci-local; rerun alone: 348 passed, 0 failed. No code change needed.

## Precheck rerun 2
spec-markers failed in scripts/symbol-move-ts.test.sh only: SYMBOL_MOVE_REQUIRE_TS_MORPH=1 with no ts-morph installed on the host. Unrelated to this branch (no scripts/ changes); without the require flag it passes 12/0. No code change; recorded as an amendment.

## Precheck rerun 3
spec-markers failed in scripts/ci-local.test.sh budget cases (7s hang-job timeouts under shared-host load). No scripts/ changes on this branch; rerun alone 348 passed, 0 failed. No code change; recorded as an amendment.

## Sibling-list check
Reviewed the 10 flagged tests; none enumerate bin/lean modules, so proddefault recorded under not_members in result.json. No code changes.
