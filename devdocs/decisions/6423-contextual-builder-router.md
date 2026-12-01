---
status: fresh
anchor: bin/lean/contextual.mjs
created: 2026-12-01
---

# ADR: contextual Thompson-sampling builder router (shadow first)

## Context

`builder_routing_large_ab: auto` is one global share per repo; it cannot learn that mid wins on some issue kinds and loses on others.

## Decision

`builder_routing_large_ab: contextual` adds `bin/lean/contextual.mjs`: context repo x class x kind, sparse contexts merge to their parent until `min_sample`, decayed Beta posteriors per arm from the run logs, P(mid) from a fixed-seed Monte Carlo clipped to `[floor, 1 - floor]`. The arm is the same sha256(seed) draw as `inLargeAb` against that probability, so the logged propensity is exact. `contextual_mode: shadow` (default) logs `builder_tier_contextual` and keeps the current routing; `on` routes with it. `stats --experiment builder-tier` reports per-context posteriors and an IPW policy value. `auto` and fixed shares are untouched.
