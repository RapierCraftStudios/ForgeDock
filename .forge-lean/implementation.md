forge-stamp: issue=6173 contract=eefcdf035dde
### Approach
The merged base (staging) already carries an attempt-settle loop in release-cigreen.mjs that waits for the rerun's attempt to advance, bounded by RERUN_SETTLE_POLLS and the deadline. It supersedes the earlier stale-grace. This branch keeps the regression tests and documents the bound.
### Changes
- bin/lean/release-cigreen.mjs: doc comment on RERUN_SETTLE_POLLS covering the #6173 stale-read case.
- bin/lean/release-cigreen.test.mjs: stale-read test; attempt-advanced-and-still-failing test (red, single rerun).
### Acceptance Criteria Status
- R1 ✅ bin/lean/release-cigreen.mjs:175-182 (settle loop), tests in release-cigreen.test.mjs
### Verification
- V1, V2, G1: pass. The stale-read tests exercise the base's settle loop; without it the stale read would trigger a second failure.
### Notes
No behaviour or env changes on this branch beyond the base's.
### Precheck failure (spec-markers)
Only failure: scripts/symbol-move.test.sh requires libcst (SYMBOL_MOVE_REQUIRE_LIBCST=1), absent on this host. Unrelated to this branch's diff; recorded as an environment_limitation amendment in result.json. No code change.

### Precheck note
`scripts/symbol-move.test.sh` fails in this worktree only because python `libcst` is not installed (`SYMBOL_MOVE_REQUIRE_LIBCST=1` turns the skip into a failure). That is an environment problem, unrelated to this diff, which touches only `bin/lean/release-cigreen*.mjs`. All 10 other cases in that script pass, as do the other suites in the job.
