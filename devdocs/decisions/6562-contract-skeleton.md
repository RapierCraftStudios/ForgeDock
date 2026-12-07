---
status: fresh
anchor: bin/lean/skeleton.mjs
created: 2026-12-07
---

# Engine-built contract skeleton: span ids, blank test_plan rows, derived repro command (#6562)

Status: accepted.

## Decision
`bin/lean/skeleton.mjs` cuts the issue into quotable spans (S1..Sn), and the plan prompt lists them. A requirement may name `"span":"S<n>"`; `autoRepairContract` fills the verbatim quote, adds a blank test_plan row per deliver requirement (bug lanes only) and derives `repro_test.command` from `verification.test_runners` or the file extension. Freeze (`snapContract`) and `forgedock check contract` share the fills. The validator's format rules (not verbatim, needs a row, repro shape) stay as the net for callers that skip the skeleton, such as the light lane; the fills make them unreachable on the freeze path.
