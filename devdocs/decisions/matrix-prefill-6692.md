---
status: fresh
anchor: bin/lean/matrix-prefill.mjs
created: 2026-12-08
---

# The engine prefills requirement-matrix cells before the hand-off round (#6692)

Status: accepted.

## Decision
Before the self-check and hand-off matrix gates, `prefillMatrix` fills an empty `file:line` evidence cell (and test id) on the builder's existing status rows from the frozen contract's deliverable links and the `git diff -U0` lane diff. Builder-written values are kept (prose evidence gets the location appended). Rows with no status row or reported deferred are never touched, so a skipped requirement stays visible (#6058). Only rows the engine cannot derive reach the conformance resume, which names them.
