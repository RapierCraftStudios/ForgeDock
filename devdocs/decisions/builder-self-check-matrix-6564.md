---
status: fresh
anchor: bin/lean/conformance-preflight.mjs
created: 2026-12-07
---

# The builder closes the requirement matrix, preserve rows and e2e proof in-session (#6564)

Status: accepted.

## Decision
- Freeze: `validateContract(..., { design })` rejects a deliver requirement whose linked deliverables are design-gate route files (`designFiles`, forge.yaml `design.routes`) unless a test_plan row at level e2e/live or an e2e validate (`isE2eCommand`) names its proof. Off without design routes. The `[type:e2e]` tag rules (`wantsE2e`, `e2e_placement`) are unchanged.
- Hand-off: `preflightFindings` builds the requirement -> file:line -> test id matrix (`requirementMatrix`) from result.json and reports each empty row as `conformance.matrix_empty`; `selfCheckFailures` treats it as red, so the existing SELF_CHECK_RED resume closes it in-session (event `HANDOFF_MATRIX_EMPTY`).
- Implement prompt: the frozen preserve rows are appended as a final checklist.
- Measurement: `firstReviewRecord` lists `catchable` kinds; `stats --first-review` reports the builder-catchable share by kind.

## Why
Deterministic checks at the earliest layer (NORTHSTAR: deterministic first); no extra LLM call.
