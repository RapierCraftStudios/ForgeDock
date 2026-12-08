---
status: fresh
anchor: bin/lean/schedd.mjs
created: 2026-12-08
---

# schedd names the slow synchronous step in "event loop stalled" lines (#6677)

Status: accepted.

## Decision
The stall line used to say only `last phase: idle`, so 388 stalls (#5990 R9) could not be attributed. `createSpanLog` remembers synchronous daemon steps of at least `SPAN_MIN_MS` (200 ms, last 50) and the stall line appends the longest overlapping ones as `slow sync steps: <name> <s>s`. Wrapped today: attach replay `readLog`, the efficiency tick `readLog`, `installedVersion`. The watch pass also sets the phase per batch. The line prefix and its 60 s rate limit are unchanged; dispatch behaviour is not touched.

## Why
Two dispatcher changes (#5990, #6502) were made blind and the count stayed high. Attribute first, then fix the step the journal names. Unwrapped candidates: `effects.mjs` sync spawns, `slo.mjs` `readLog`.
