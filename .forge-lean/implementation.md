forge-stamp: issue=6605 contract=586a979d3e58
### Approach
The open-finding pre-check no longer uses the GATE_PASS marker, so only the final staging-review verdict is a GATE_PASS (one per head). gateState counts only that verdict. The conflicts workflow stops cancelling on label/edit events.
### Changes
- scripts/review-staging-pre.sh: clean pass posts FORGE:OPEN_FINDING_PASS (no GATE_PASS substring).
- scripts/review-staging-pre.test.sh: new marker expected; asserts no FORGE:GATE_PASS.
- bin/lean/release.mjs: gateState pass requires FORGE:GATE_PASS:TYPE=staging-review.
- bin/lean/release-status.test.mjs, bin/lean/release.test.mjs: fixtures use the staging-review marker; new gateState tests.
- bin/tests/gate-marker-scan.test.mjs: pre-check fixture renamed; concurrency regression test.
- .github/workflows/check-commands.yml: cancel-in-progress only on push.
- .forge/post-deploy-checks.json: dco-no-startup-failure.
- commands/review-pr-staging.md: doc.
### Acceptance Criteria Status
- R1 ✅ scripts/review-staging-pre.sh:277-287, bin/lean/release.mjs:257
- R2 ✅ scripts/review-staging-pre.sh:279
- R3 ❌ dco.yml unchanged: startup_failure cause is not in the repo (file identical on main/staging, no change since last success 2026-12-02); needs Actions-side diagnosis
- R4 ✅ .github/workflows/check-commands.yml concurrency
- R5 ✅ bin/lean/release-status.test.mjs gateState tests
- R6 ✅ same tests, scripts/review-staging-pre.test.sh
- R7 ✅ post-deploy check registered (.forge/post-deploy-checks.json)
### Verification
- bash scripts/review-staging-pre.test.sh: 63 pass.
- node --test release-status, release, gate-marker-scan, review-staging, release-review, release-cigreen, release-gate: 306 pass. The new gateState test fails on base (legacy marker counted).
### Notes
Marker rename: consumers matching `FORGE:GATE_PASS` substring no longer see the pre-check.

## Precheck failure
spec-markers step 2 failed only in symbol-move-ts.test.sh (ts-morph absent locally, required by env flag); unrelated to this diff, recorded as an environment amendment in result.json.
- ci-precheck "Spec marker / placeholder check": only `scripts/symbol-move-ts.test.sh` fails (1 case), because ts-morph is absent in this sandbox while CI installs it (check-commands.yml:488) and sets SYMBOL_MOVE_REQUIRE_TS_MORPH=1. No symbol-move file is touched by this change; all other steps (including check-spec-bash, review-pr, review-roster, symbol-index, symbol-move suites) pass. Left to CI.
