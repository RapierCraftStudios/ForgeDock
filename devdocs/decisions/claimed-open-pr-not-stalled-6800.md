# claimed.open_pr issues are not a stalled runner (#6800)

Context: an issue refused for `claimed.open_pr` (#6742) stays in `pending`, so `evaluateDispatchStall` counted it as ready-but-unlaunched and schedd re-hosted a healthy batch (#6760).

Decision:
- `orchestrate.mjs` persists `claimHeld` as `state.claimed` (written only when non-empty), mirroring `ownedWaits` (#6572).
- `evaluateDispatchStall` excludes issues in `state.claimed` from the ready set.
