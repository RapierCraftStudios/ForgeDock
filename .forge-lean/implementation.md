forge-stamp: issue=6261 contract=c62b92f2ca01
### Approach
In-process per-key promise-chain lock in the filed-issue seam; read-back after the waiter edit.
### Changes
- bin/lean/filed-issue.mjs: `withKeyLock`, `withIssueLock`; `updateWaiters` serialized per issue with read-back re-apply; `ensureFiledIssueDetailed` serialized per key.
- bin/engine-cli.mjs: `makeEnvIssue.release` holds the issue lock across update, empty check and close.
- bin/lean/filed-issue.test.mjs: three #6261 regression tests.
### Acceptance Criteria Status
- R1 ✅ filed-issue.mjs updateWaiters lock; engine-cli.mjs release
- R2 ✅ guidance adapted (per-issue promise chain)
- R3 ✅ read-back in updateWaiters
- R4 ✅ ensureFiledIssueDetailed lock
### Verification
- node --test bin/lean/filed-issue.test.mjs: pass; the 3 new tests fail against the base file.
- node --test bin/lean/engine-filed.test.mjs bin/lean/basered.test.mjs: pass (33).
- eslint on the 3 files: clean; conformance check: PASS. No formatter configured. The checks CLI widened to the full suite, which was not run.
### Notes
Cross-process races remain out of scope. No new env vars.

### Precheck failure (spec-markers)
Only scripts/symbol-move.test.sh failed: python libcst is missing on this host and SYMBOL_MOVE_REQUIRE_LIBCST=1 makes the skip fatal. Unrelated to this diff (bin/ only); recorded as an environment amendment, no code change.

## Precheck failure: ci-local.test.sh budget assertions
3 budget-exhaustion assertions failed with negative `duration_ms` (host clock behaviour on this WSL2 machine). The branch changes no `scripts/` files, so no code change; recorded as an environment amendment in result.json.
