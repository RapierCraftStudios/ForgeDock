forge-stamp: issue=6262 contract=c396bd225a4b
### Approach
Filter centrally in `findFiledIssues` so every caller is protected; add an age window to the gap reopen.
### Changes
- bin/lean/filed-issue.mjs: list now requests `author`; matches kept only if the author is a bot/trusted login or the REST association (gh-assoc `issueAssociation`) passes `isTrustedActor`; unreadable = untrusted.
- bin/lean/lane-audit-gap.mjs: picks an open hit, else one closed within REOPEN_WITHIN_MS; otherwise creates a new gap issue.
- bin/lean/filed-issue.test.mjs, lane-audit-gap.test.mjs, basered.test.mjs: mocks carry authors; new regression tests.
### Acceptance Criteria Status
- R1 ✅ bin/lean/filed-issue.mjs:21-31
- R2 ✅ (guidance followed) bin/lean/filed-issue.mjs:21-31
- R3 ✅ bin/lean/lane-audit-gap.mjs:49-51
### Verification
- `node --test bin/lean/filed-issue.test.mjs bin/lean/lane-audit-gap.test.mjs bin/lean/basered.test.mjs bin/lean/gh-assoc.test.mjs`: 47 pass, 0 fail.
- New "untrusted author" test fails with the old filed-issue.mjs (verified).
- conformance check: PASS. No formatter configured in the repo.
### Notes
An extra `gh api` call per untrusted-looking matched issue. No env vars added (isTrustedActor honours existing FORGE_TRAIL_TRUSTED_*).
### Precheck failure (ci-local.test.sh budget tests)
Three budget-exhaustion assertions failed with negative `duration_ms` (clock step on the host); the branch touches no scripts/ files. Rerun of `bash scripts/ci-local.test.sh`: 336 passed, 0 failed. Environmental flake, no code change.
### Precheck failure (symbol-move.test.sh)
Only failure in the spec-markers step: "libcst required (SYMBOL_MOVE_REQUIRE_LIBCST=1) but not available". The host has no libcst and the branch touches no scripts/ files. Rerun without the flag: 10 passed, 0 failed. Environmental; recorded as an amendment in result.json, no code change.
