---
status: fresh
anchor: bin/pool/agent.mjs
created: 2026-12-07
---

# Pool admission: pooled disk seed, measured CPU projection, stale agents in status (#6531)

Status: accepted.

## Decision
- `reservationGb` (bin/pool/agent.mjs) reserves a repo's own p90 once it has `disk_min_samples`; before that it borrows the p90 of all repos' samples on the same agent, and only then the static `sandbox_disk_growth_gb` (3.5). Cross-agent seeding would need a router API change and is not done.
- `estimateFor` CPU is the measured p75 + 0.05 (minimum 0.1) once `estimate_min_samples` exist, and may be below the slice; the projected-peak gate (`peakUse`, launch charge) uses it. `used()` still sums slices for the `cpus_free` hard cap; memory keeps its slice floor.
- `forgedock pool status` prints one `stale agent` line per skewed or failed-upgrade agent with `forgedock pool upgrade <name>` (`staleStatusLines`, bin/lean/engine-skew.mjs).
- The router's lane-ceiling 503 is unchanged: it is already returned only when every eligible host is capped.
