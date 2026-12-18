# Release train re-checks merge_blackout before the landing merge (#6902)

Context: `runReleaseTrain` checked `release.merge_blackout` only at its start, so a train that began just before a window could land inside it.

Decision:
- The window is checked again after the train branch is cut and the wave PRs are merged into it, before the deploy fence and claim are taken and before the landing PR is created.
- A hit sets `state.train.state = "HELD"` and returns `stopped`. The train branch and merged wave PRs are kept.
- A later run with the same train branch and a `HELD` train skips the cut, branch push and wave merges and lands the kept branch.
- Persistence across processes depends on the caller saving `state.train`; the managed CLI runner (`bin/lean/release.mjs`) builds fresh state per run and is not changed here.
