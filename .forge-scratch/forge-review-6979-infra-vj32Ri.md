<!-- FORGE:REVIEW-AGENT:infra -->
Reviewed-SHA: b608d60b4471a65f0938044f95c6ea2a586e222d

## Infrastructure & Deploy Safety Audit

**Scope used**: SCOPE_MODE=scoped. Infra slice = DEPLOY_WIRING_FILES `.github/workflows/ci.yml`, `.github/workflows/dco.yml` (commit 219f0ead). Read both files in full at head, plus the lane DCO gate in `bin/lean/lean.mjs:5749-5752`.

### Deploy Risk: LOW
No containers, services, secrets, env vars or migrations change. Only GitHub Actions triggers/concurrency.

### Downtime Risk
| Change | Restart Required? | Impact | Mitigation |
|--------|-------------------|--------|------------|
| ci.yml: `pull_request` now also on `staging` | No | More Actions runs (public repo, free minutes) | per-PR concurrency cancels superseded runs |
| dco.yml: `pull_request_target` → `pull_request` | No | DCO runs again (was `startup_failure` since 12-03) | — |

### Blue-Green Compatibility
N/A (no runtime component).

### Checks performed
- **Concurrency keys**: ci.yml `pull_request.number || github.ref` gives distinct groups for PR runs (`CI-<n>`) and staging pushes (`CI-refs/heads/staging`); no collision. dco.yml groups by PR number; fine.
- **DCO under `pull_request`**: the job needs `contents: read` only, posts nothing, and fetches `HEAD_SHA` from origin with a fork fallback. Fork PR head SHAs can be fetched from the base repo. The script works on `BASE_SHA`/`HEAD_SHA` via `git merge-base`/`git log`, not on the working tree, so the change of checkout ref (merge ref, not base) does not affect the result.
- **Gate consumers**: the lane gate (`lean.mjs:5750`) blocks only on a `dco`-named check in state `failure`; a pending check still passes, as before. The workflow/job names are unchanged, so name matching still works.
- **Sibling drift**: no deploy workflow shares jobs with ci.yml in this slice; nothing changes there.
- **Secrets/prereqs**: none.

### Findings

**INFRA-1 (POSSIBLE, MEDIUM): `.github/workflows/dco.yml:10`. The DCO check now runs the PR's own copy of the workflow.**
Under `pull_request_target` the base branch's `dco.yml` was run, so a PR could not change its own check. Under `pull_request` GitHub runs the workflow file from the PR merge ref. A PR that edits `dco.yml` (for example, adds `exit 0` to the "Check DCO sign-off" step) gets a green DCO check while it has unsigned commits. The lane gate (`lean.mjs:5750`) and release CI-green trust that check by name.
**Failure scenario**: an external PR changes the step to `run: exit 0` and adds an unsigned commit. The DCO check is green, and the change is caught only if a human notices the workflow edit in review.
Net effect: this still improves on the current state (every run was `startup_failure`, so nothing was checked). Mitigation options: CODEOWNERS/ruleset protection on `.github/workflows/**`, or a release-side DCO recheck against base's script.
**Scope**: changed

**INFRA-2 (POSSIBLE, LOW): `.github/workflows/dco.yml:20` / `ci.yml` `unit-tests` job have no `timeout-minutes`.**
Both jobs now run on every PR into staging, which is far more often than before. A hung run holds a runner for the 360-minute default. `shell-tests` already sets 20.
**Failure scenario**: a hanging `npm test` on a lane PR blocks a runner slot for 6 h, until a new push cancels the run.
**Scope**: pre-existing

**INFRA-3 (POSSIBLE, LOW): `.github/workflows/dco.yml:35`. The step name "Checkout base branch" is now inaccurate.**
Under `pull_request`, `actions/checkout` defaults to `refs/pull/N/merge`, not the base. The script uses SHAs, so this has no functional effect; the label misleads.
**Failure scenario**: a maintainer debugging DCO assumes the working tree is the base and reads the policy from the wrong revision.
**Scope**: pre-existing

Note: the ci.yml header says PRs into staging were deliberately not run before (owner 2026-11-27). This PR reverses that policy, which the operator should confirm. It is not a defect.

### Rollout Recommendation
**Strategy**: Full deploy (workflow-only; rollback = revert commit 219f0ead).

### Files Reviewed
`.github/workflows/ci.yml`, `.github/workflows/dco.yml` (at b608d60), `bin/lean/lean.mjs:5745-5755`.

---
*Infrastructure safety audit*

<!-- REVIEW-FINDINGS-START -->
<!-- FINDING:INFRA-1|POSSIBLE|MEDIUM|.github/workflows/dco.yml:10|pull_request runs the PR's own dco.yml so a PR can neuter its DCO check; gate trusts it by name -->
<!-- FINDING:INFRA-2|POSSIBLE|LOW|.github/workflows/dco.yml:20|dco and unit-tests jobs lack timeout-minutes now that they run on every staging PR -->
<!-- FINDING:INFRA-3|POSSIBLE|LOW|.github/workflows/dco.yml:35|Step name Checkout base branch is inaccurate under pull_request (merge ref) -->
<!-- REVIEW-FINDINGS-END -->
