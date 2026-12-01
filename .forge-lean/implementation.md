forge-stamp: issue=6205 contract=a862018de386
### Approach
Derive a typed `parked{reason, auto_clear, since?}` from the legacy hold-like rows (pure module), attach it without renaming outcomes, persist it on FORGE:STATE, and stop release freezes from gating admission.
### Changes
- bin/lean/parked.mjs: new; PARK_REASONS, parkedOf, withParked, parkedFromSuspend.
- bin/lean/orchestrate.mjs: `update()` attaches `parked`.
- bin/engine-cli.mjs: suspendMarker writes/clears `parked` in FORGE:STATE beside `suspend`.
- bin/lean/intake.mjs: freeze sources (ledger, pr) carry `admission:false`.
- bin/lean/issuewatch.mjs: githubIntake ignores `admission:false` pauses.
- bin/stats/weekly.mjs: gapCause checks `parked` first.
- devdocs/modules/lean.md: entry.
- bin/lean/parked.test.mjs, bin/lean/intake.test.mjs: tests (old "release PR pauses the pass" test rewritten to the new rule).
### Acceptance Criteria Status
- R1 ✅ (guidance) bin/stats/weekly.mjs:107
- R2 ✅ bin/lean/parked.mjs, orchestrate.mjs:573
- R3 ✅ bin/lean/issuewatch.mjs:768, intake.mjs
- R4 ⏸ deferred (contract)
- R5 ✅ bin/engine-cli.mjs:1462; test in parked.test.mjs
### Verification
- V1 node --test (parked, intake, orchestrate-pause/heldroot/envhold, release-merge-hold): pass; parked test fails without the fix (module absent).
- G1 batch + batch-health: pass; weekly, issuewatch, lean tests: 1006 pass, 0 fail.
- `conformance check` still prints `R5: no test deliverable linked`: D2 links only R2; amendment requested in result.json. The full-suite checks widened and were not run.
### Notes
Outcome strings unchanged. No formatter config exists in the repo.
- Precheck failure `spec-markers` (ci-local.test.sh REG-6, a 2s-timeout timing test): flaky under host load (1 then 8 different failures across reruns, negative duration_ms). Branch touches no scripts/ or commands/; recorded as an amendment, no code change.

- ci-local precheck: REG-6 in scripts/ci-local.test.sh failed once under host load (2 s timeout test, job_timeout instead of the cap reason); unrelated to this diff (no scripts/ changes); rerun alone: 327 passed, 0 failed.

## Stale-list follow-up
The eight flagged tests (checks, conformance, execution.e2e, execution, fixround, guardgate, ledger, release-mergeback) do not enumerate bin/lean modules at the flagged lines; `parked` recorded under `not_members` in result.json. No test edits.
