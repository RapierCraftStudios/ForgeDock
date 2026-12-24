---
status: fresh
anchor: bin/lean/hold.mjs
created: 2026-12-02
---

# Reserved forge:hold label (#6426)

Status: accepted.

## Decision
Operators misused `needs-human` to keep intake off an issue they were hand-building. `forge:hold` is now the one reserved label for it. `bin/lean/hold.mjs` (a leaf module, the `engine-filed.mjs` pattern) owns `HOLD_LABEL` and `isHeld`; `parityMiss` (all watch modes), the `--select` selector (`reconcile.mjs`), the OpenCode preflight and the maintenance listing skip it, and the skip is logged as `held`, not a stall. `forgedock issue hold|release <n>` and `/issue --hold` apply and remove it. A pull request never releases a hold (#7070, below). pipeline-status reports holds older than 7 days with no open linked PR.

## A pull request never lifts a hold (#7070)
Until 1.90.1 the PreToolUse hook removed `forge:hold` from every issue a `gh pr create` command closed (R8 of #6426), and `forgedock issue pr-check <pr>` did it for an existing PR. On 2026-12-24 that released AlterLab#45681 as a session opened PR #45793, and the no-milestone drain ran and merged a lane (PR #45795) nobody had asked for. Both are removed, with the `FORGE_HOLD_AUTORELEASE` opt-out. A hold ends only when the label is removed, by `forgedock issue release <n>`, or at the expiry recorded with it (#6682). An open PR that closes a held issue still keeps it out of the stale-hold report.

## Not changed
The batch `holdIssues` concept (`bin/engine-cli.mjs`) and `needs-human` semantics are unrelated and untouched.
