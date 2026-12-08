---
status: fresh
anchor: bin/lean/owner-queue.mjs
created: 2026-12-08
---

# `forgedock status --owner-queue` lists open owner and rollout asks (#6650)

Status: accepted.

## Decision
`bin/lean/owner-queue.mjs` reads GitHub only (paginated search for `FORGE:OWNER_ASK` / `FORGE:ROLLOUT_ASK`, then each issue's comments) and lists every unresolved ask: issue, kind, age in days, options (`unknown` when none parse), oldest first, with one median/max summary line for the digest (G5) and `--json` with the same fields. An ask is resolved by a closed issue or a later trusted `FORGE:DECISION` comment; untrusted comments never count. The comment shapes posted by `postdeploy-check.mjs` and `prefilter.mjs` are unchanged.
