---
status: fresh
anchor: scripts/ci-local/select.mjs
created: 2026-12-01
---

# Standalone test selection: `ci-local.sh select` (#6372)

Status: accepted. Part of #6169 (bounded CI).

## Decision

Repo CI can call the lane planner's selection engine directly: `ci-local.sh select --repo . --base REF --cmd '<test command>' [--max-ratio 0.5] [--json]`.
It reuses `scopeCommand` (refgraph-nodetest for node, pytest, jest, vitest) and falls back to the full command on unknown impact (lockfile, unknown language,
empty selection) or wide fan-out. Wide fan-out has two forms: the absolute file cap in `scoping.mjs` and the relative `--max-ratio` (selected/total tests),
applied by `wideFanout` after selection with widen reason `fan-out-ratio`.

## Not done here

`.github/workflows/ci.yml` stays full on staging push (tier contract); `ci.tiers`, result cache, quarantine, audit and budget are sibling issues of #6169.
