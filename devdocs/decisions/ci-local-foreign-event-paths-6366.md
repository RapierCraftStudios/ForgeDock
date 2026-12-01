---
status: fresh
anchor: scripts/ci-local/lib.mjs
created: 2026-12-01
---

# ci-local: other events' github.event.* paths resolve to null (#6366)

Status: accepted.

## Decision
The ci-local expression evaluator models a pull_request event. A `github.event.<x>` path outside `pull_request` and `before` (merge_group, inputs, push...) now resolves to `null`, as GitHub does for a non-matching event, so `github.base_ref || github.event.merge_group.base_ref` falls through to the lane base instead of deferring every job of the workflow. Unknown `github.event.pull_request.*` subpaths and keys outside `GITHUB_KEYS` still defer (their values would be guesses). Per-step deferral of unresolvable env is not done: it needs lazy env evaluation in `buildJob`.
