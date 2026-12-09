---
status: fresh
anchor: bin/lean/release-preflight.mjs
created: 2026-12-09
---

# Rolling staging: pinned cut at the last green commit, self-merging version sync (#6829, epic #6828)

Status: accepted (slice 1 of 3).

## Decision
- In `release.mode: snapshot`, `stagingHealthStep` calls `findGreenCut` when staging HEAD is not green: the newest FIRST-PARENT staging commit since the last release (compare of the default branch to staging, followed through `parents[0]` from the tip, newest first; PR-branch commits reachable only through a merge's second parent are never candidates, release review of #6842 BUG-2) whose required checks are all green and whose `package.json` version is not behind the default branch's (the previous release's version sync). `preflightStep` records it as `state.cut`; `cutSnapshot({at})` pushes `release/<id>` there and drops bundle PRs merged after it. No green commit: refuse with the reason.
- The release branch is pinned. `recut` no longer moves it to the staging tip (it was the only staging re-sync: a force push of the tip); it only merges the default branch for a late p0 (`main-sync`), fast-forward. Test: staging moves, the release head and record are unchanged.
- `postMergeStep` merges the version-sync PR itself: `gh pr merge --auto`, else a direct merge when `mergeStateStatus` is CLEAN, `gh pr update-branch` when BEHIND. A failure prints `ERROR` and comments on the release PR.
- `orchestrate --pause` with a reason mentioning a release prints a warning that releases need no freeze.

## What in today's flow actually required a freeze
Read from `bin/lean/release*.mjs`, `bin/review-staging.mjs`, deploy-gate:
1. **`mode: freeze` preflight** (`preflightStep`): refuses while lanes run or PRs target staging and holds every batch at K=1. Not needed in snapshot mode (already optional since #5276).
2. **Staging HEAD must be green** (`stagingHealthStep`): a busy staging rarely sits green. Removed by the green-commit cut.
3. **Version-sync PR left for a human** (#6791): staging could not be cut again until it merged, so staging was held still. Removed by the self-merge.
4. **`fix_mode: recut` and fix-on-staging-then-fresh-cut**: re-synced the branch from staging, so the bundle grew while waiting. Slice 1 stops the re-sync; slice 2 replaces the blocker flow with cherry-picks.
5. **Verification against the live staging environment** (release-verify, deploy): any staging merge changes what is verified. Slice 3.
6. **`review-staging` and the deploy-gate** key on the release PR head SHA and refuse when it moves (`head moved since the review`); with a pinned branch the head moves only by the release's own commits, so they need no freeze.
7. Nothing in the tool stops a session pausing batches "for release": now warns.
