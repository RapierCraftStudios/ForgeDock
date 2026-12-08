---
status: fresh
anchor: bin/lean/conformance-preflight.mjs
created: 2026-12-08
---

# The requirement matrix checks that evidence resolves (#6672)

Status: accepted.

## Decision
- `requirementMatrix(contract, result, readFile)`: with a `readFile`, a row whose `file:line` evidence names an unreadable file or a line past its end is an empty row (`conformance.matrix_empty`), so the in-session resume closes it before review. Without `readFile` it stays format-only. The hand-off call in `lean.mjs` passes a worktree reader.
- `FINDING_PITFALLS` gains `conformance.unimplemented`, the dominant first-round kind.
- `.forge/post-deploy-checks.json` gains the lowercase id `r4-metric` (the uppercase `R4-metric` fails `CHECK_ID_RE`).

## Why
#5345 R4 missed (67.6% clean-first vs 85%). `review_unimplemented` was reaching the reviewer with evidence that did not resolve. Deterministic, 0 LLM calls, Δm 0 (NORTHSTAR rules 5, 6).
