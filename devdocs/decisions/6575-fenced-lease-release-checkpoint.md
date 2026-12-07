---
status: fresh
anchor: bin/lean/lanelock.mjs
created: 2026-12-07
---

# A dispatcher-ended lane releases its lease fenced and logged; a stopped lane is asked to checkpoint (#6575)

Status: accepted.

## Decision
`clearLease` takes an optional `holder` (fence on `lease.by`) and reports `LEASE_RELEASED {issue, holder, reason}` into the batch log; orchestrate's lost-lane requeue and ended-lane settle pass the reason, so the requeue launches in the same pass instead of waiting out the TTL. A lane whose lease was cleared stops renewing it. A halted remote batch writes a `checkpoint` request on each kept lane's FORGE:STATE; the lane commits and pushes a WIP checkpoint at its next renewal, which the existing resume-from-checkpoint path (lean.mjs) picks up on relaunch. The efficiency report carries `deadLeaseIdleMin`, the minutes spent in a `lease-held` deferral on a lane the dispatcher had ended (target 0).
