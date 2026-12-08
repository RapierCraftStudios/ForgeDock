# 6635: a release freeze parks the lane at its merge step, with no timer

- Decision: while an open, non-draft release PR freezes the integration branch (`releaseMergeHold` kind `release-freeze`), the merge-hold loop in `bin/lean/lean.mjs` never ends the lane with `ci-pending`. It emits `parked: release-freeze (#<pr>)` (reason in `bin/lean/parked.mjs`) and re-polls GitHub every 30s.
- Why: the worktree, branch, review and contract stay live (NORTHSTAR non-negotiable 9). Only the release PR merging or closing lifts the freeze, and then the usual merge gates re-run against the new head.
- Unchanged: the `release-ci` and `manual` hold kinds keep the `ciMaxMinutes` timeout.
- Status: `forgedock release status` shows the same `parked: release-freeze (#<pr>)` line while the release PR is open.
