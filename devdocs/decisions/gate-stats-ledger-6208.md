---
status: fresh
anchor: bin/lean/gate-stats.mjs
created: 2026-12-01
---

# Gate block-rate ledger (#6208)

Status: accepted. Part of #6199 (lane economics); serves NORTHSTAR non-negotiable 4 (gates must mean something).

## Decision

1. `bin/lean/gate-stats.mjs` records one verdict row per gate per lane (`pass` or `block`, with `truePositive` true, false or null) in
   `~/.forge/gate-stats/<gate>.jsonl`. Recording is best-effort and never changes a gate decision. Wired gates: `ci`, `dco`,
   `conformance`, `guard`, `page`, `design` (lean.mjs `gateRec`). `docsgate` is not wired in this change.
2. A block counts as a true positive only when a fix round after it ended green (CI, conformance) or the failure is a real
   missing artifact (DCO). Guard, page and design blocks stay `null` (unknown) until a reviewer signal exists.
3. `node bin/lean/gate-stats.mjs` prints per-gate block rate and true-positive rate over 30 days and marks gates with no true
   positive `DELETE-CANDIDATE`.
4. Deferred to a dated follow-up (2026-12-31): deleting candidate gates, folding the rest into the builder's pre-PR check, and the
   under-25k-lines and config-defaults target. They need 30 days of ledger data first.
