<!-- FORGE:REVIEW-AGENT:material-change -->
Reviewed-SHA: b608d60b4471a65f0938044f95c6ea2a586e222d
## Material Change Analysis

**Scope:** scoped mode, 0 reviewed PRs. All 35 bundle commits are unreviewed, so I read the whole bundle diff `origin/main...b608d60b` (46 files, +1605/−223) across 13 PRs: 6958 6960 6961 6963 6964 6966 6967 6968 6970 6974 6976 6978 6981.

### Changes by category

| PR | Category | User-facing? | Summary |
|---|---|---|---|
| #6974 | BUG FIX (behaviour change) | yes, consumers | A lane merge into a non-default branch (staging, develop, milestone/*) no longer closes its issue. The issue keeps `workflow:merged` and gets a `FORGE:AWAITING_RELEASE` note. `--select` batches skip `workflow:merged` issues (`reconcile.mjs isMergedOpen`), and `status` reports them as excluded. |
| #6976 | NEW FEATURE | yes | A close-once-live pass (`live-due.mjs`): reopen repair, a sweep of hand-merged PRs that use closing keywords (14 days), and a capped live reconcile. Runs in the schedd due timer (when the live SHA moves or every 6 h) and in `forgedock close reconcile`. New command `forgedock close track <issue> --pr <n>`. New key `deploy.live_release_command` read from plain forge.yaml (docs/CONFIG.md). |
| #6978 | BUG FIX | yes | The live reconcile skips `forge:hold` issues. It checks the hold on the first read and again before writing. |
| #6970, #6981 | BUG FIX / SECURITY | internal | `parseRuling` reads decorated adjudicator rulings, retries once and then fails closed. #6981 removes the nested-quantifier ReDoS (CodeQL js/redos) that #6970 introduced. |
| #6961 | ENHANCEMENT | internal (thin lanes) | Builders can dispute declared checks, and the adjudicator rules on them. A red check is re-run once on the same head, and a pass is logged as a flake (`THIN_CHECK_FLAKY`) and not charged to the lane. New event fields are in docs/EVENTS.md. |
| #6960 | BUG FIX | internal | Caches and installs that probes create (`__pycache__`, `node_modules`, …) are still removed but no longer reported as `THIN_PROBE_TAMPERED`. |
| #6964 | BUG FIX | yes (design gate) | With `require_visual_check` and `design.routes` set, the lane precheck needs real screenshot evidence for each route file at every viewport. Text like "screenshots owed" no longer passes. |
| #6966 | BUG FIX | internal | Release fix issues carry `FORGE:RELEASE_FIX` and count as engine-filed, so standing `--select` batches do not claim them. |
| #6967 | BUG FIX | internal | Clashes between frozen test paths and lane-check rules (more phrasings, and untyped blocks) now recover as `contract.policy_conflict` instead of a product-decision escalation. |
| #6958 | PERFORMANCE / INFRASTRUCTURE | pool hosts | The WSL pool agent keeps one resident PowerShell probe instead of starting one per reading. It runs no probe on a host with 0 lanes, and the `reg.exe` drive lookup is cached. |
| #6963 | INFRASTRUCTURE (CI) | repo | `ci.yml` also runs on PRs into `staging`, and its concurrency group is now per PR. `dco.yml` moves from `pull_request_target` to `pull_request`. This fixes a startup_failure on every run since 2026-12-03, and the workflow and job names stay the same. |
| #6968 | DEPENDENCY / chore | — | Version back-sync to 1.87.0. |

No migrations. No new secrets or environment variables. No dependency changes.

### Breaking changes
1. **Lane merges no longer close issues (#6974/#6976).** A repo needs `deploy.live_release_command` before merged issues close, in any of three places: `.forge/release.yaml` on the default branch, `deploy.engine.live_release_command`, or plain `deploy.live_release_command`. Without it, merged issues stay open with `workflow:merged` and drop out of every `--select` batch. The docs describe this ("unset means merged issues stay open").
2. **`forgedock close reconcile` now writes more.** Unless `--dry-run` is passed, it also runs the reopen repair (removing a stale `workflow:merged`) and the closing-keyword tracking of hand merges.
3. **The DCO check now runs as `pull_request`.** On fork PRs it gets a read-only token, which is all it needs. The check names are unchanged, so the gates that look for "dco" still match.
4. **CI now runs on every PR into staging.** This spends GitHub Actions minutes on each lane PR (owner-approved direction).

### Pre-deploy / post-deploy actions
- Pre-deploy: confirm that each consumer repo has a live SHA source. ForgeDock's local `forge.yaml` sets `deploy.live_release_command` (npm version tag), and AlterLab's local `forge.yaml` sets it too (`scripts/operator/live-release-sha.sh`). Any other consumer repo needs one before it upgrades.
- Post-deploy: restart schedd so the due timer picks up the close-once-live pass. Restart only when no remote lanes are running (schedd restart ends remote lanes). Then run `forgedock close reconcile --dry-run` once per repo and check the rows: `verified`, `held` and `awaiting-promotion`.
- Post-deploy: on the first DCO run after the merge, confirm it is no longer startup_failure.
- Pool hosts: upgrade the agent in a Legion upgrade window to get the #6958 probe change.

### Findings
- **MC-1 (LOW):** no warning when `deploy.live_release_command` is unset. The live reconcile returns a "nothing reconciled" reason that schedd swallows (`catch {}` and no summary log), and `forgedock doctor` has no check for it. After this release, a consumer repo without the key collects open `workflow:merged` issues that no selector picks up, and nothing tells anyone. This is by design (fail closed), but it is silent.

<!-- REVIEW-FINDINGS-START -->
<!-- FINDING:MC-1|MEDIUM|LOW|bin/lean/live-reconcile.mjs:146|With deploy.live_release_command unset, merged issues on non-default branches stay open forever and drop out of selectors, with no doctor check and no schedd log line: add a doctor/startup warning -->
<!-- REVIEW-FINDINGS-END -->
