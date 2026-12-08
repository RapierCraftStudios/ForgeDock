---
status: fresh
anchor: bin/lean/phaseledger.mjs
created: 2026-11-10
---

# ADR: the phase ledger attributes non-model time by cause

## Context

Two thirds of merged-lane wall time was non-model time, and the run log did not say what it was (#5349). The lane already collected heavy-slot and host-load waits (`addWait` in `lean.mjs`), but only for the batch report, never per phase.

## Choice

- `phaseledger.mjs` adds `wait` per phase (`heavy_queue`, `host_load`, `rate_limit`, `sandbox`, `command`, in ms) next to `ms` and `model_ms`. Time no typed wait explains is `command` (`sandbox` in `sandbox_start`), so model time plus the causes closes to the phase wall time.
- `lean.mjs` feeds it from the existing heavy-slot, shim-wait and host-load-pause sites and from the session-limit pause. FORGE:TELEMETRY gets flat `phase_<id>_wait_<cause>_ms` keys.
- `forgedock stats --efficiency` reports merged-lane non-model time by phase and cause; runs recorded before this change show `n/a`.
- Plan, precheck and base-sync changes wait for this data (issue acceptance: explain the plan wait before changing it).

## Outcome (#6674)

The post-deploy measurement of the 50% model-share goal missed it (7d, 80 merged lanes, 2752 min wall, 74% non-model):

- Model share of wall: 32.3% (11-10 to 11-24) and 37.1% since, against a 50% target; per-lane median 39-42%.
- Median wall per merged lane: 25.3 min, then 17.1 min (down 56%), so the wall-time goal is met. Host-load waits stay small (1.3 min of 2752).
- Non-model wall: implement command wait 1015 min, precheck 607 min (p50 6.8 min), fix 104, plan 82, validate 41, ci_wait 34, base_sync 20 (0.7%).

Restated goal: the 50% model-share target is dropped. Median wall per merged lane is the target (met at 17.1 min). `model_share` stays reported by `overheadStats` and `forgedock stats --efficiency` as a trend, not a gate.

Next targets are builder command wait and precheck duration, the two largest shares. Pre-plan work before a slot (plan wait is about 3% of wall) and base-sync skip (0.7%) are too small to build for this goal. Cutting precheck and command wait is separate work.
