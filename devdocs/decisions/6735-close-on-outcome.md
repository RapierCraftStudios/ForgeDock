---
issue: 6735
status: fresh
anchor: bin/lean/outcomecheck.mjs
created: 2026-12-08
---

# ADR — Close on outcome: an issue that declares an outcome check stays open until the outcome moves

## Decision

An issue may declare `## Outcome`: a re-runnable command (any stats command, metrics endpoint or measurement script), a target (`>= 0.95`) and a window. This supersedes "closing on merge is unchanged" of `6647-outcome-state.md` for those issues only.

- On merge the lane closes the PR's part only: the issue stays open under `workflow:awaiting-outcome`, with a FORGE:OUTCOME pending record (command, target, window, prior attempts).
- The existing post-deploy sweep (`sweepDue`) evaluates the check after the window. Met closes the issue as completed with the numbers. Missed removes the label so the issue is back in the lane queue, with the numbers and the list of prior attempts in a comment.
- A merge that is dark (a touched flag off or under 100% rollout) or diagnostics-only cannot claim the outcome: `closePlan` records `partial` and the issue stays open.
- An issue with no `## Outcome` section closes on merge exactly as before.

No model call, no new scheduler, nothing repo-specific.

## Rejected

- A separate runner: `sweepDue` already runs on the post-deploy schedule.
- Closing and reopening later: the issue would read as fixed in the meantime, the problem this solves.

See also: `6647-outcome-state.md`, `6495-outcome-purpose-close.md`.
