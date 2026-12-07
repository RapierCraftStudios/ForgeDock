---
status: fresh
anchor: bin/lean/orchestrate.mjs
created: 2026-12-07
---

# Standing orders idle through a tripped breaker; quarantined agents stay off the batch breaker (#6517)

Status: accepted.

## Decision
A `--select` batch (reconcile seam) keeps napping and reconciling when its selector drains while the breaker is tripped, and `breakerClearable` holds an idle tripped standing order open, so it ends only by `--cancel`. A transport breaker that clears by cooldown re-runs the admission pass instead of skipping pending issues as unrunnable. `credential fetch failed` is its own host signature (`credential`), counted per (signature, agent). When `quarantineAgent` is provided, a quarantined agent's engine-errors past the bounded requeues no longer count on the batch breaker; without placement callbacks the batch breaker still counts them (loop guard, #5988).
