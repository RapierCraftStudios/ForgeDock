---
status: fresh
anchor: scripts/analytics-history.py
created: 2026-12-01
---

# /analytics history as a deterministic ledger script (#6263)

Status: accepted. Triage amendment on #6263.

## Context

`/analytics` treated history as optional, kept no per-issue target metric, no falsified levers and no pinned metric definitions,
and counted issues as delivered at merge. A missing or misconfigured `history_file` silently became a "first audit".

## Decision

1. The ledger operations are `scripts/analytics-history.py` (load, grade, falsified, definitions, recent-issues, append). Facts
   (does the file exist, do siblings exist, verdict bands, keyword match, definition diff, 30-day closed issues) come from the script;
   the spec keeps one judgment line each (same-meaning lever, ambiguous metric, recurrence evidence).
2. `load` exits 3 when the path is unset, the file is unreadable, or it is missing while sibling or backup history files exist: the spec
   stops and asks for the path. A lone missing file is a first audit.
3. Grading verdicts: improved/worsened/unchanged (outside a 20% band, `better: down` by default), `pending` before `check_after`,
   `unverified` without target fields or measurement. Only a graded verdict counts as delivered.
4. The ledger stays the existing history YAML. A bare list still loads; `append` writes `{audits, falsified_levers, metric_definitions}`
   and rejects `issues_created` entries without `target_metric`, `value_at_filing`, `check_after`.
5. Pinned metric definitions are never overwritten by `append`; a change is flagged until the ledger is edited. Codebase-agnostic: no product names.

## Rejected

- Prose rules in the spec: unenforceable, and the spec size budget forbids growth. The spec shrank by about 2.5 KB.
- A separate sidecar ledger file: a second file to locate is the failure being fixed.
- Node implementation: no YAML dependency in the repo; the spec already uses python3 + PyYAML.
