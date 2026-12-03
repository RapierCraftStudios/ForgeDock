forge-stamp: issue=6487 contract=5565d4b95302
### Approach
queueBlockers adds blockers to the first live, unpaused, current-engine-version batch, else starts a new batch, and reports the batch only once every blocker is admitted (pending/running).
### Changes
- bin/lean/release.mjs: batches seam gains live/engineVersion; new version, admitted, startBatch seams.
- bin/lean/release-review.mjs: queueBlockers selection, startBatch fallback, admission polling.
- bin/lean/release-review.test.mjs, bin/lean/release.test.mjs: regression tests.
### Acceptance Criteria Status
- R0-R8: ✅ bin/lean/release-review.mjs (queueBlockers), bin/lean/release.mjs (seams)
### Verification
- V1 node --test release-review.test.mjs release.test.mjs: exit 0 (149 pass); new tests cover stale/no-state.json batch, live add, unadmitted -> null.
### Notes
No env vars. Prettier not applied (not the repo formatter for bin/lean).

### Precheck
spec-markers failure is flaky ci-local.test.sh 4057/4059 (timing under shared-host load; passes on rerun, untouched by this branch). Recorded as an amendment.
- Precheck spec-markers failure was scripts/ci-local.test.sh timing tests (ticket order, wait/timeout), not touched by this diff. Reruns on this tree gave 345/3 failed under load, then 348 passed, 0 failed.

## Precheck failure (ci-local.test.sh)
Unrelated to this diff (only bin/lean/release*.mjs changed); timing-flaky budget tests on a loaded host. Recorded as an unrelated-failure amendment in result.json; no code change.
- Precheck spec-markers reruns fail on a different repo-script test each time (ci-local timing tests; then symbol-move-ts: ts-morph not installed in this environment). None touch this diff (only bin/lean/release*.mjs and tests); treated as environment/flaky, no code change.
