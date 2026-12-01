forge-stamp: issue=6329 contract=2537fabb6ee0
### Approach
Fix each review finding at its source, with a red-first regression test per finding.
### Changes
- bin/lean/gh-budget.mjs: ETag primed before the GraphQL read; generation counter stops a read that began before a write from re-caching (issue.view and repo.view); rate file defaults to ~/.forge/gh-rate.json (0700), O_NOFOLLOW read, O_EXCL|O_NOFOLLOW temp write, O_EXCL lockfile around note/sample merges (stale after 10 s), heldUntil clamped to 70 min.
- bin/pool/agent.mjs: pending resize/upgrade also require launching === 0.
- bin/lean/conformance.mjs: isNoRepro accepts "no-repro-" (hyphen then space/end) and en/em dash.
- .github/workflows/publish.yml: sync step GH_TOKEN = SYNC_PR_TOKEN || GITHUB_TOKEN.
- Tests: gh-budget.test.mjs, pool-survive-6282.test.mjs, no-repro-6296.test.mjs, new bin/tests/publish-sync-token-6329.test.mjs.
### Acceptance Criteria Status
- R1 ✅ gh-budget.mjs validatedIssue; R2 ✅ withFileLock; R3 ✅ readNoFollow/heldUntilOf; R4 ✅ defaultRateFile; R5 ✅ agent.mjs:1044,1048; R6 ✅ publish.yml (secret provisioning is an owner action); R7 ✅ conformance.mjs:517.
### Verification
- V1 (gh-budget, no-repro-6296, conformance tests): pass. V2 (pool-survive-6282, pool-lane-tools): pass.
- New gh-budget tests (6 fail on base), pool test (fails on base), publish token test: all fail without the fix.
- conformance check: only R6 "no test deliverable linked" remains; the contract is frozen and the test file is added by amendment (add-deliverable in result.json), which the local check does not apply.
### Notes
Rate file moved from tmpdir to ~/.forge/gh-rate.json (FORGEDOCK_GH_RATE_FILE still overrides). New secret SYNC_PR_TOKEN optional. The checks CLI widened to the full suite (CI config touched), so only targeted tests were run; no formatter is configured in the repo.
### Precheck failure (spec-markers)
scripts/symbol-move.test.sh failed only because libcst is unavailable on this host with SYMBOL_MOVE_REQUIRE_LIBCST=1; the branch does not touch that script. Recorded as an environment-failure amendment in result.json; no code change.
- Precheck `scripts/symbol-move.test.sh` fails here only because the sandbox python has no `libcst` while CI sets SYMBOL_MOVE_REQUIRE_LIBCST=1 (.github/workflows/check-commands.yml:486, where CI installs it). This is an environment gap, not caused by this change: the diff touches none of scripts/symbol-move*. All other steps in that job passed (10+ suites, 0 failed).
