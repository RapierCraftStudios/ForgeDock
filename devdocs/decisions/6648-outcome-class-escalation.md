---
issue: 6648
status: fresh
anchor: bin/lean/outcomeclass.mjs
created: 2026-12-10
---

# ADR — Post-merge repeat-class escalation into one class-level issue

## Decision

`escalateClasses` (bin/lean/outcomeclass.mjs) runs inside `sweepDue` after outcome evaluation: deterministic, read-only adapters (gh), no lane, no model call, nothing gated.

- Closed issues carrying an `outcome:*` label are grouped by failure signature: an explicit `[class:<sig>]` or `class:`/`signature:` label, else the check id of the `FORGE:OUTCOME` record, else an outcome code (`ci.red`) in the title; and by hot area (`area:<first two path segments>` of the closing PRs' changed files).
- When N or more closures share a signature and the latest recorded outcome is `missed`, exactly one class issue is opened (marker `FORGE:OUTCOME_CLASS`, `- Signature:` line). N comes from forge.yaml `outcome_class: {threshold: N}`, default 3; `enabled: false` opts out.
- Re-runs update that issue's body in place and never duplicate it. Closures and later open symptom issues get one pointer comment (`FORGE:OUTCOME_CLASS_LINK #N`), posted once.
- Signature extraction is generic: no repo-specific class names.

## Rejected

- A model call to cluster symptoms: the tracker forbids new model calls.
- Gating lanes on recurrence: recurrence handling left the lane to keep lane cost at 0.
- Editing outcomeevidence.mjs: outcome state lives in outcomestate.mjs; a separate module keeps `sweepDue` change small.

See also: `6647-outcome-state.md`, `5751` (recurrence design pass).
