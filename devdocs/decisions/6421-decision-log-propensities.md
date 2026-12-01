---
status: fresh
anchor: bin/lean/decision-log.mjs
created: 2026-12-01
---

# ADR: log propensities for routing and experiment decisions

## Context

`BUILDER_ROUTE` and experiment assignments logged only the chosen arm. Without the probability of that arm, outcomes could only be compared naively, and the router's own selection (easier issues to mid) confounded them.

## Decision

Every builder-tier and experiment decision emits a `DECISION_LOG` {decision, policy, arm, arms, p, context, seed}. Rules log `p:1`, `policy:"rule"`. The A/B logs the share in force (`mid: share`, `top: 1 - share`). `decisions: [{decision, arm, p}]` rides on RUN_TERMINAL and MERGE_LEDGER. `stats --experiment` adds self-normalised IPW merge, zero-rework and $/merge per arm next to the naive numbers. The draws (routing.mjs `inLargeAb`, experiment.mjs `assignArm`) are unchanged and already seed-deterministic; the seed is now logged.
