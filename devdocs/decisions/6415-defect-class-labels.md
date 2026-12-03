---
issue: 6415
status: fresh
anchor: scripts/issue-create.sh
created: 2026-12-02
---

# ADR — bugs are classified defect:regression|wrong|gap at intake; escapes exclude gaps

## Context

The `bug` label is unreliable: some bugs are features never built, and some `feat`-titled issues carry `bug`. Every escape metric inherited that noise.

## Decision

`scripts/issue-create.sh` relabels `bug` to `enhancement` when the title starts with `feat|perf|epic|refactor` (logged on stderr), and adds `defect:regression` (cited `#N` with a cue), `defect:gap` (add/support/missing cue) or `defect:wrong` to bug issues without a `defect:*` label. Regexes in bash, since the script has no node dependency. `bin/stats/escapes.mjs` drops `defect:gap` issues from attribution and prints their count.

## Consequences

Classification is heuristic and creation-time only; investigate-time reclassification is not done here.
