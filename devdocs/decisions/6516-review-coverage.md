---
issue: 6516
status: fresh
anchor: bin/lean/conformance.mjs
created: 2026-12-07
---

# ADR: review coverage is measured, large diffs are sharded, adopt enforces a floor

## Context

An adopted 134-file PR merged after round 1 was `review.incomplete` and a 208-token re-ask (rows only, no diff, #4160) turned it into `conforms`. Completeness was judged on row shape; nothing compared the reviewer's reach with the changed files.

## Decision

- `reviewCoverage()` (conformance.mjs) counts a changed file as reviewed only when a reviewer-written row cites it or `files_reviewed` lists it; engine-filled rows never count.
- From `engine.review_shard_files` (default 40) reviewed files, the lane adds one read-only reviewer call per shard (each lists the files it read), the repair prompt lists uncited files, and a repaired review below `engine.review_min_coverage` (default 0.8) stays `review.incomplete` (never degraded-merged).
- An adopted PR of that size whose final coverage is under the floor ends needs-human `review.coverage_low` (recoverable), in shadow too. Other lanes only record the `REVIEW_COVERAGE` event.
- Small diffs keep the single-call #4160 flow unchanged.
