---
status: fresh
anchor: bin/lean/postdeploy-check.mjs
created: 2026-12-08
---

# FORGE:ROLLOUT_ASK carries rollout state evidence and decision options (#6653)

Status: accepted.

## Decision
A post-deploy check blocked by a rollout that is `off`, `shadow` or at `<n>%` raises one owner ask per flag. The ask shows mode, percent, days since the last change and exposure, read from an optional `ROLLOUT_STATE: {json}` line of the check output, and lists the decision options (promote, record a keep-off decision, extend the hold). A missing field shows `unknown`; an unreadable or unrecognised state fails closed to mode `unknown` and is still reported. The dedupe hash is unchanged: one ask per flag, re-posted only when the evidence changes.
