forge-stamp: issue=6284 contract=b9d1ca497c16
### Approach
Make a failed staging back-sync visible on the publish run, and stop a release from being cut while staging lags the published version.
### Changes
- .github/workflows/publish.yml: sync step gets `id: staging_sync`; new step after "Create GitHub Release" writes `$GITHUB_STEP_SUMMARY` and exits 1 on sync failure.
- bin/lean/release-preflight.mjs: `stagingHealthStep` refuses when staging package.json version < default branch version, naming the sync branch.
- bin/lean/release-preflight.test.mjs, bin/tests/publish-sync-pr-6284.test.mjs: new tests.
- bin/lean/release.test.mjs: fixture keeps `ref=main` level with staging pre-publish (the guard reads it).
- devdocs/decisions/staging-version-guard-6284.md: decision note.
### Acceptance Criteria Status
- R1 ✅ publish.yml (Report a failed staging sync step, retry loop already on base)
- R2 ✅ bin/lean/release-preflight.mjs stagingVersionBehind / stagingHealthStep
- R3 ✅ publish.yml summary + exit 1
- R4 deferred (owner action: repo setting)
### Verification
- V1 node --test publish-sync-pr-6284 + release-preflight: pass; new guard test fails on base (no guard, returns ok).
- G1 release.test.mjs + release-preflight.test.mjs: pass. conformance check: PASS.
### Notes
Resume past the cut skips cached steps, so the guard does not block a post-merge resume.
### Precheck note
spec-markers step failed only in symbol-move.test.sh: 'libcst required but not available' (host lacks python libcst). Unrelated to #6284 (no diff in scripts/symbol-move*); recorded as an environment amendment.
- Precheck "Spec marker / placeholder check": the only failure is `scripts/symbol-move.test.sh` ("libcst required ... but not available"). The host python lacks libcst and the check sets SYMBOL_MOVE_REQUIRE_LIBCST=1. This is a toolchain/environment problem, unrelated to this change (no file under scripts/symbol-move* changed); every other test in that chain passed.
