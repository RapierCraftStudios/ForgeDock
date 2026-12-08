# 6495: outcome-purpose issues do not close on scaffolding

Decision: deterministic checks only (no LLM call). Out-of-band rows need an `artifact`; an acceptance/benchmark/outcome issue (title or label) with a deferred outcome requirement closes partial with `Refs`, `awaiting-measurement`, and an epic transfer (#5339 mechanism) instead of a rollup entry.

Rejected: counting a single deferral over 1/3 as purpose (would reverse #6332's "one deferral never holds"); filtering `followupItems` (rows are index-aligned with the filing result, so `pendingTracking` excludes them instead).

Δm: none (no new filing path; it removes rollup filing for these rows).

See also: `6647-outcome-state.md` (close on merge is unchanged; the outcome state is recorded afterwards).
