---
status: fresh
anchor: bin/lean/hold.mjs
created: 2026-12-02
---

# Reserved forge:hold label (#6426)

Status: accepted.

## Decision
Operators misused `needs-human` to keep intake off an issue they were hand-building. `forge:hold` is now the one reserved label for it. `bin/lean/hold.mjs` (a leaf module, the `engine-filed.mjs` pattern) owns `HOLD_LABEL` and `isHeld`; `parityMiss` (all watch modes), the `--select` selector (`reconcile.mjs`), the OpenCode preflight and the maintenance listing skip it, and the skip is logged as `held`, not a stall. `forgedock issue hold|release <n>` and `/issue --hold` apply and remove it; `forgedock issue pr-check <pr>` releases the hold of every issue a PR closes. pipeline-status reports holds older than 7 days with no open linked PR.

## Not changed
The batch `holdIssues` concept (`bin/engine-cli.mjs`) and `needs-human` semantics are unrelated and untouched.
