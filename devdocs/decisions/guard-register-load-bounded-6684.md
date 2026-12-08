---
status: fresh
anchor: bin/lean/guardgate.mjs
created: 2026-12-08
---

# Guard register load is paged and time-bounded (#6684)

Status: accepted.

## Decision
`collectGuards` reads the FORGE:GUARD register in pages (50 issues per `gh issue list`, newest first, continuing from the oldest `createdAt`) instead of one 500-issue call. `loadGuards` bounds an index rebuild to 20 s (`INDEX_REBUILD_BUDGET_MS`); over it the cached index, else `[]`, is used and no partial index is written. The gate is best effort, so a cold lane with a slow GitHub skips guards rather than waiting minutes. `guard_run` carries `load_ms`.
