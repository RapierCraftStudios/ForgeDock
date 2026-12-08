---
issue: 6647
status: fresh
anchor: bin/lean/outcomeevidence.mjs
created: 2026-12-08
---

# ADR — Merged outcome-class issues carry an `outcome` state: pending, met, missed

## Decision

An outcome-class issue (as identified by #5750) still closes on merge; closing behaviour is unchanged. Afterwards its verdict is kept as state on the issue:

- At merge the issue gets `outcome: pending` (label or typed annotation), with the bound check id and the metric baseline.
- A scheduled, read-only step on the existing post-deploy schedule evaluates the bound baseline check and sets `outcome: met` or `outcome: missed`, recording baseline, observed and window in an annotation. No lane, no model call.
- `missed` files at most one follow-up issue carrying the numbers, attached to the class item from the repeat-class issue (G4) when one exists, otherwise to the original issue. Re-evaluating the same check does not file again, and a miss never opens a fresh symptom lane.
- `pending` older than the check's declared window with no data is reported as `unknown` in the digest (G5), not left silently pending.
- An issue with no bound check stays unstated; it is never reported `met`.

Evaluation is idempotent: the same check on the same data yields the same state and no second filing.

## Rejected

- A model call to judge the outcome: the check already produces numbers, and the tracker forbids new model calls or turns.
- A new lane per miss: it would repeat the symptom lane the class item exists to stop.
- Treating "no bound check" as `met`: it would make repeat closures look like real fixes, the problem this solves.

See also: `5750-outcome-vs-proposal.md`, `6495-outcome-purpose-close.md`.
Superseded for issues declaring `## Outcome` by `6735-close-on-outcome.md`.
