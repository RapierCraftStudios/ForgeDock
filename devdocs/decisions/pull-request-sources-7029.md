# Pull requests are not work items, and the merge step honours a hold (#7029)

Context: GitHub numbers issues and pull requests in one series and `gh issue view N` answers for both. A lane reported an open PR as its
dependency; the batch queued the PR, a lane split it into sub-issues, and their PRs merged although an operator had asked for a hold.

Decision:
- `orchestrate` never queues a PR. A dependency that is a PR is logged and skipped; the dependent ends `skipped: dependency #N is a pull
  request that has not merged` and is re-admitted when the PR merges. A PR closed without merging does not satisfy it. A declared
  prerequisite and an operator `--add` go through the same probe (`pullStateOf`). An unreadable type adds nothing.
- `merge-refusal.mjs` `mergeRefusal` is read right before `gh pr merge`, by the lane and by the merge train:
  - the issue, or any issue it was split from (`**Parent**: #N`, else the `FORGE:ORIGIN` parent), is a PR: never merged; needs-human
    `merge.derived_from_pr`, the PR stays open.
  - `forge:hold` on the PR or on the issue: not merged. The lane waits up to its CI limit, then ends `ci-pending`; the train keeps the PR
    queued and merges the ones behind it. Removing the label lets it continue.
  - labels or an ancestor that cannot be read: not merged, retried. A merge cannot be undone, so this check fails closed.

To hold a PR, put `forge:hold` on it or on its issue. A plain comment is not read: lanes and operators can post from the same account.
