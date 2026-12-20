<!-- FORGE:REVIEW-AGENT:regression-risk -->
Reviewed-SHA: b608d60b4471a65f0938044f95c6ea2a586e222d
## Regression Risk Assessment

Scope: staging -> main, bundle PRs #6958 #6960 #6961 #6963 #6964 #6966 #6967 #6968 #6970 #6974 #6976 #6978 #6981 (46 files, +1605/-223; scoped mode, all 35 commits unreviewed). CI at the head is green; only `forge/deploy-gate` is pending.

### Dependency map / integration points

| Area | PRs | Integration points | Risk | Rollback |
|---|---|---|---|---|
| Close-once-live: a lane merge into staging no longer closes the issue (`merge-close.mjs`, lane close path, merge train `postMerge`, batch seam `makeReconcile.closeIssue`, selector `isMergedOpen`, `probe.fixSha`, `merged-park`, `live-due` + schedd due timer, `forgedock close track`) | #6974 #6976 #6978 | GitHub issue state/labels across every consumer repo; schedd daemon; `deploy.live_release_command` (`.forge/release.yaml` on default, `deploy.engine`, or the new plain `deploy.live_release_command`); merge-train records persisted before the upgrade (no `mergeCloses` field, so they stay open, which is fail-closed) | **Medium.** Every repo's close flow changes. Throughput depends on the reconcile cap (REG-1). | Easy, but leaves state: on revert, issues already open with `workflow:merged` are closed by the pre-existing #5704 reconcile. FORGE:AWAITING_RELEASE comments are inert. |
| Thin lane: declared-check disputes, flaky re-run, adjudicator retry, tolerant `parseRuling` (ReDoS fix) | #6960 #6961 #6970 #6981 | Lane merge gate (`lean.mjs` precheck + `runThinGate`), adjudicator sessions (cost), FORGE:THIN_PROBES artifact (restore path) | Low–Medium. The merge gate is relaxed by design (REG-3). Check rulings are not persisted (REG-2). | Easy (code only) |
| Pool host probe: one resident PowerShell instead of a spawn per reading; `/capacity?max_lanes=0` | #6958 | Agent ↔ router protocol (both directions compatible: old agents ignore the query; new agents treat a missing query as null). Windows/WSL interop socket. `hostMemFree`/`hostPower` signatures changed (`env` dropped, `run()` returns JSON); no other callers outside health.mjs and the tests. The bundle closure stays inside bin/pool (node builtins only). | Low. A slow host caps the 4 s wait on /health, /capacity and heavy acquire; launch waits up to the 10 s probe timeout. A failed query reads as null, so there is no gate (same as before). | Easy: reinstall the previous agent bundle. Agent upgrades only in upgrade windows (Legion). |
| Workflows: `ci.yml` PR trigger now also on PRs into `staging`, concurrency per PR; `dco.yml` `pull_request_target` → `pull_request` | #6963 | Check names unchanged ("dco" lookup in the lane merge gate and release CI-green still matches). More Actions runs per lane PR (public repo: free). Reverses the 2026-11-27 "PR CI only on release PRs" comment. | Low (REG-4) | Easy |
| Design gate: `require_visual_check` screenshot rows whatever `design.gate` is | #6964 | Repos with `design.require_visual_check: true` and a non-blocking gate now get conformance.unimplemented rows on lanes that touch routes. The staging review path passes `shots=null`, so it is unaffected. | Low–Medium for those repos: lanes that merged before may now block on missing screenshots. Intended (#6952). | Easy |
| envgap `POLICY_TEST_RE` widened; untyped builder block → CONTRACT_POLICY_CONFLICT | #6967 | Outcome code routing (needs-human with a different code) | Low | Easy |
| Engine-filed marker FORGE:RELEASE_FIX | #6966 | Selector exclusion of release-fix issues | Low | Easy |
| Version bump | #6968 | package.json / plugin.json | Low | n/a |

### Workflow sibling drift
There is no `deploy-production.yml` in this repo, so ci.yml has no deploy sibling to diff. `ci.yml` and `dco.yml` keep their job and step names, and no install or PYTHONPATH steps changed.

### Database / docker-compose
No docker-compose, Postgres or Redis changes. N/A.

### Env vars / config
- New optional key `deploy.live_release_command`. It is read with the vendored js-yaml and is not in `config-schema` CLOSED sets, so validation does not complain. When it is unset (and there is no release.yaml or deploy.engine value), lane-merged issues never close (REG-5).
- No new env vars. `FORGE_POSTDEPLOY_ROLLUP` is unchanged.

### Test coverage
Every changed module has tests in the bundle (live-due, live-reconcile, merge-close, merged-park, mergetrain, orchestrate-reconcile, probe, thin, design-gate, envgap, pool-host-probe, pool-host-mem-gate). Gaps:
- No test covers a capped reconcile followed by the schedd due-gate (REG-1).
- No test covers restoring thin check rulings from the artifact (REG-2).

### Rollback plan
1. Revert the release merge on main and publish a patch. Code-only rollback; no migrations.
2. After the revert, issues already left open with `workflow:merged` + FORGE:AWAITING_RELEASE are closed by the pre-existing #5704 live reconcile (`forgedock close reconcile`). Nothing has to be cleaned up by hand.
3. Pool agents: reinstall the previous bundle inside each host's upgrade window. The router change is backward compatible, so the router and the agents can roll back independently.
4. Workflows: revert `ci.yml`/`dco.yml`. Note that a reverted `dco.yml` goes back to `pull_request_target`, which (per the PR) ends in startup_failure on this public repo.

### Findings
- **REG-1 (MEDIUM): the close cap and the schedd due-gate together throttle closes to 10 per 6 h.** `reconcileLive` closes at most `DEFAULT_MAX_CLOSE = 10` per pass and reports the rest `capped` "for the next run" (the comment says schedd runs every 15 min). But `scheddDue` calls `g.mark()` after every pass, and `makeDueGate` only reruns when the live SHA changes or `DUE_EVERY_MS` (6 h) has passed.
  - A release that makes N > 10 issues live closes 10, then waits 6 h per 10 more. 40 issues take ~18 h. A repo whose lanes merge more than ~40 issues a day between releases builds an unbounded open `workflow:merged` backlog.
  - Every lane merge now depends on this pass to close (#6974), so this directly affects close latency and the net-issue-flow metric.
  - Fix: don't `mark()` (or rerun soon) while any row is `capped`, or raise the cap for schedd.
- **REG-2 (LOW): thin check rulings are not persisted.** The thin snapshot (`thin.mjs:564`) persists the probe `rulings`/`disputes` but not `checkIds`, `excusedChecks`, `checkRuledValid` or `checkDisputeLog`. A lane restored from FORGE:THIN_PROBES (rerun or resume) forgets that a declared check was ruled unrelated. It charges the check again under a possibly different `checkN` id, so the builder re-disputes and pays for another adjudicator session. If the new ruling differs, a check excused before the restore can stop the lane.
- **REG-3 (LOW): the lane merge gate can now pass with a red declared check.** Two #6933 changes allow it:
  - A red declared check that passes on one re-run is dropped as flaky (`lean.mjs:3034`).
  - A check an LLM adjudicator rules "unrelated" is excused for the rest of the lane, including the merge gate (`chargeChecks`).
  - The safety net ("CI still runs it") only exists where PR CI runs on the lane's base branch. This release adds that for this repo (#6963). Consumer repos with no PR CI into staging can now merge a red declared check into staging and find out only at release CI.
- **REG-4 (LOW): a PR can now change the DCO check it is judged by.** On `pull_request` the workflow file comes from the PR head. Under `pull_request_target` it came from the base. A PR can now edit `dco.yml` to always pass, and the check is still named "DCO Sign-Off Verification". The lane merge gate and release CI-green trust any check whose name contains "dco". The trade-off is accepted in the PR (pull_request_target startup_failure). The regression is that DCO is no longer tamper-proof for contributor PRs.
- **REG-5 (LOW): an upgrade with no live SHA source silently stops lane-merged issues from closing.** The close behaviour now depends on configuration. On a consumer repo with no `live_release_command` anywhere (`.forge/release.yaml`, `deploy.engine` or `deploy.live_release_command`), lane-merged issues stay open with `workflow:merged` for good after the upgrade. Before, they closed on merge. CONFIG.md documents this ("unset means merged issues stay open"), but neither `forgedock doctor` nor config validation warns. This repo (local forge.yaml) and the main consumer (`.forge/release.yaml` on main) do set it.

<!-- REVIEW-FINDINGS-START -->
<!-- FINDING:REG-1|HIGH|MEDIUM|bin/lean/live-due.mjs:139|Close cap (10/pass, live-reconcile.mjs:38) plus the schedd due-gate mark after a capped pass (engine-cli.mjs:3136): leftover merged issues wait 6 h per 10 closes; backlog grows when more than ~40 issues a day merge -->
<!-- FINDING:REG-2|MEDIUM|LOW|bin/lean/thin.mjs:564|Thin snapshot omits declared-check rulings (excusedChecks/checkRuledValid/checkIds): a restored lane re-charges excused checks and re-adjudicates -->
<!-- FINDING:REG-3|MEDIUM|LOW|bin/lean/thin.mjs:502|Merge gate relaxed: flaky re-run and LLM-excused declared checks let a red check merge; safe only where PR CI runs on the lane base -->
<!-- FINDING:REG-4|MEDIUM|LOW|.github/workflows/dco.yml:10|pull_request runs the PR's own dco.yml: a PR can edit the DCO check that the lane gate and release CI-green trust by name -->
<!-- FINDING:REG-5|MEDIUM|LOW|bin/lean/merge-close.mjs:14|After the upgrade, repos with no live_release_command never close lane-merged issues; no doctor/config warning -->
<!-- REVIEW-FINDINGS-END -->
