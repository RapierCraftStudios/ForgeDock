---
status: fresh
anchor: bin/lean/issuewatch.mjs
created: 2026-12-01
---

# A bare awaiting-promotion label is not a promotion wait (#6365)

Status: accepted. Follow-up to #6336 and the release review of #6355.

## Decision

- `verifyMerge` marks a failure `baseMismatch` only when the base mismatch is the sole cause: the PR is not `review-degraded` and every required check is green on its head.
- `verifyClosed` honours the `awaiting-promotion` label only for that marker. A review-degraded PR or a red required check escalates (needs-human, reopen) whatever the label says.
- A label-only wait stays in `pendingVerify` and is re-verified each tick (`verifyFrom` cleared so a draining watch is not held); the comment and label are written once.
- `defaultBuildIndex` (recall index build at lane start) uses an async `spawn` with a 180 s kill timer instead of `spawnSync`.
