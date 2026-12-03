---
status: fresh
anchor: bin/lean/engine-skew.mjs
created: 2026-12-02
---

# engine_skew re-admit is pinned to the host engine (#6399)

Status: accepted.

## Decision
A lane held for `env.engine_skew` was re-admitted when the best placeable agent reached the host's engine, but dispatch could still place it on an older agent, which held it again. A skew re-admit now records `skewPin(host)` (the host major.minor as `X.Y.0`) and dispatch passes it as `ctx.minLaneEngine`. The sandbox provider sends it as the launch spec's `min_lane_engine`, so the router places the lane only on an agent at that engine or defers with `pool.engine_old`. The same `env.engine_skew|ran|host` signature after a re-admit is not held again: the row ends once, naming the stale agents with their `upgrading` state and `upgrade_error`. The orchestrator saves failed-upgrade agents in the batch state and `orchestrate --status` prints them.

## Rejected
Re-admitting on the minimum engine over placeable agents: one permanently failed agent would block re-admit forever.
