# 6634: automatic release freeze

While a non-draft release PR (head = integration branch, base = a default branch) is open, `releaseMergeHold` holds lane merges (kind `release-freeze`), whatever the release PR's CI state. Detected from GitHub (`gh pr list` with `isDraft`), no operator flag.

- Exceptions: lane PR labelled `release.fix_label` (default `release-fix`), or `forgedock release allow <pr> --reason` (audited control, state key `releaseAllow`).
- `release.freeze_during_release_pr: false` restores the pending-CI hold only (repos without a release-branch flow). The freeze applies only when the caller passes the lane PR number.
- The freeze gates the merge step only, never admission.
