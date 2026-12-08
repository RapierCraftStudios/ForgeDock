---
issue: 6673
status: fresh
anchor: bin/stats/efficiency.mjs
created: 2026-12-08
---

# Decision: retire the calls/turn target and its ALERT

## Context

#5347 R7 set a calls/turn p50 target of 2.0 with an `ALERT` below 1.5. The post-deploy measure (`stats --efficiency
--compare 2026-11-10 --offline`) found p50 1.03 after the #5874 prompt change, so the alert fires on every batch.
Turns/merge was 38.3 (+15.3) overall, but matched by size L was -19.5, M -2.1, S +9.2. Cost per merge fell
($2.03 to $1.19) and implement wall p50 fell 12.2 to 7.1 min.

## Decision

- `#4580` already retired calls/turn as a gate: whether two calls are independent is a judgment no script enforces. The
  code still alerted. The `ALERT` line and `CALLS_PER_TURN_ALERT` are removed (NORTHSTAR 8: a gate that always fires is a bug).
- The `tools: calls/turn p50` line stays, informational, as do `tool_calls_per_turn_p50` and `COMPARE_KEYS`.
- Success is turns/merge matched by size class, which `stats --efficiency --compare` already prints
  (`compare matched <size>`), plus cost per merge and implement wall.
