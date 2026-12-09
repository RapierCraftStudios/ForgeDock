---
status: fresh
anchor: bin/lean/release-pick.mjs
created: 2026-12-09
---

# Blocker fixes by cherry-pick onto the pinned release branch, delta review of the pick only (#6830, epic #6828)

Status: accepted (slice 2 of 3). Owner-approved contract change, 2026-12-09. Amends the verdict step of #6164 for snapshot releases.

## Context
The release contract (CI green first, one review, file every finding, CRITICAL/HIGH stop the release, fix on staging, cut a fresh release) made a blocker cost a whole new cut and review, so people froze staging to keep the next release small.

## Decision
In `release.mode: snapshot` (the rolling-staging mode of #6829):
- A confirmed blocker is fixed by a PR into staging (a normal lane or a hand fix). The release tool then cherry-picks exactly that fix's commit onto the pinned release branch: `forgedock release fix <release id> --pr <N>` (`release-pick.mjs` `releaseFix`), and automatically at the next `fixes` step of a resume when a blocker issue's fix PR has merged (`autoPick`, `pickFixes`). The rest of staging is never pulled in; the pick is a recorded `fix` pick in `FORGE:RELEASE`, and `checkChain` still proves head = cut + exactly the recorded picks.
- `rewindAfterPick` records `state.pick = {from, to, prs}` (`from` = the head the last review covered, kept across several picks) and voids the head-bound steps (`ci-green`, `review`, `fixes`, `mark-ready`, `rehearsal`, `promotion`) and the stale blocker verdict. `runRelease` re-runs them from `ci-green`: required CI on the new head, then ONE delta review (`runReview({delta: state.pick.from})`, review-staging `--delta`) over the pick only, then the gate is re-evaluated and the release merges on GATE_PASS (when `--merge` / `release.auto_merge`).
- A pick that does not apply cleanly stops with that reason: nothing is picked, nothing is pushed, the steps are left as they were, conflicts are never resolved automatically. The fallback is today's fresh cut (close the release, run `forgedock release` again).
- With `release.fix_forward: off` a blocker no longer closes the release PR in snapshot mode: it stays open and the job stops waiting for the fix; the blocker issues are still queued in the open batch.
- Unchanged: nothing found by review is ever fixed inside the release PR by hand; non-blocking findings are only filed (and bounded, #6443); `mode: freeze` (the default) behaves exactly as before; a managed release (ledger state) picks only through the automatic path on resume, the verb refuses because it would write a state the ledger does not see.

## Why safe
The review verdict of the pre-pick head is not reused: the delta review and CI run on the new head. The delta base is the reviewed head, so the review covers precisely the picked commits. A stale `FORGE:GATE_PASS` cannot merge a new head: promotion reads the marker after the delta review's summary, and `--match-head-commit` pins the merge to the verified head.
