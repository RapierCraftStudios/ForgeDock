---
status: fresh
anchor: bin/lean/release-review.mjs
created: 2026-12-07
---

# A fix already on staging by hand does not block the release (#6620)

Status: accepted.

## Decision
`issueMerged(issue, {base})` also treats a CLOSED issue as fixed when a merged PR into `base` references it (`Closes/Fixes/Resolves #N` in the body, or the number in the branch name), not only the `workflow:merged` label. A fix lane ending `invalid` or `already-fixed` counts as merged when that check holds. The lane result is recorded in `fixloop.lanes[head]`, so a resume never re-dispatches a lane that already ended for the same head; any other non-merged ending still blocks.
