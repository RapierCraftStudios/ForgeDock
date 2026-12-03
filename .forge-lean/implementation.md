forge-stamp: issue=6493 contract=6a769c9c8534
### Approach
Two guards in `acceptance.mjs`, `shipGuard` and `closeGuard`, wrap `gateByRef`. Each engine merge and close path calls the matching guard first, and the hook does so for `gh issue close`.
### Changes
- bin/lean/acceptance.mjs: add `shipGuard` and `closeGuard`. Both fail closed on read errors.
- bin/lean/mergetrain.mjs: `mergeOne` hands a PR back as `merge.acceptance` when the guard is not ok.
- bin/lean/lean.mjs: the lane merge is deferred with code `merge.acceptance`, and `closeMergedIssue` leaves a gated epic open.
- bin/lean/release.mjs: both promotion merges are guarded. The PR view now also reads `headRefName`.
- bin/lean/issuewatch-decisions.mjs: the decision close is guarded.
- bin/engine-cli.mjs: the batch `closeIssue` and the env-issue release close are guarded.
- bin/hooks/pre-tool-use.mjs: `checkEpicClose` denies `gh issue close` of a gated epic (Rule 2b).
- Tests: acceptance.test.mjs (6493 guards), mergetrain.test.mjs (milestone PR refused), release.test.mjs (fakes return `headRefName`).
### Acceptance Criteria Status
- R1 ✅ acceptance.mjs shipGuard, mergetrain.mjs mergeOne, lean.mjs merge, release.mjs
- R2 ✅ acceptance.mjs closeGuard, lean.mjs closeMergedIssue, issuewatch-decisions.mjs, engine-cli.mjs, pre-tool-use.mjs checkEpicClose
- R3 deferred (post-deploy metric)
- R4 ✅ reasons are carried in every refusal
- R5 ✅ guidance followed
- R6 ✅ guidance followed
### Verification
- `node --test` on acceptance, mergetrain, issuewatch-decisions, release and review-staging: 140 pass, 0 fail.
- lean, pre-tool-use, engine-cli, orchestrate and conformance tests: 1468 pass, 0 fail.
- The new tests need the guard functions, so they cannot pass without the fix.
- eslint on the changed files is clean. `conformance check` and `check precheck` both end `check: PASS`.
- The repo has no formatter configured, so eslint was the only style check.
### Notes
The hook fails open when `gh` cannot read the issue; the engine paths fail closed. An app-side merge is not interceptable here.

## Precheck failure (spec-markers)
symbol-move-ts.test.sh fails on the missing ts-morph module in the sandbox (environmental); the branch changes no scripts/ files. Recorded as an amendment in result.json; no code change.
