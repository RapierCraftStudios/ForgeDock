forge-stamp: issue=6321 contract=a8daa311009a
### Approach
Keep the earlier commit (seeding, ENV_RE, tests, package.json exclusion) and add a package-files regression test.
### Changes
- bin/lean/hostconfig.mjs: seed empty uv.toml, pip.conf, npmrc when missing.
- bin/lean/basered.mjs: ENV_RE matches failed-to-open-file under hostconfig/.
- bin/lean/hostconfig.test.mjs, bin/lean/basered.test.mjs: seeding, uv --version, env classification tests.
- package.json: files adds !bin/**/*.test.mjs.
- bin/tests/package-files.test.mjs: asserts the exclusions.
### Acceptance Criteria Status
- R1 ✅ hostconfig.mjs:32-33
- R2 ✅ hostconfig.test.mjs (uv --version test)
- R3 ✅ basered.mjs:16
- R4 ✅ package.json:38, package-files.test.mjs
### Verification
- V1 node --test hostconfig, basered, package-files: 32 pass, 0 fail. Seeding test fails on base (files absent, ENOENT).
- V2 check-test-tmp-cleanup.sh: OK. conformance check: PASS.
### Notes
No env var changes.
### Precheck failure (ci-local.test.sh REG-6 / 4057)
Timing assertions that flake under host clock skew (negative durations in the log; REG-6 passed on rerun). Branch does not touch scripts/ci-local*; recorded as an amendment, no code change.
### Precheck failure (symbol-move.test.sh libcst)
Host has no python with libcst, and the CI step sets SYMBOL_MOVE_REQUIRE_LIBCST=1 so the skip becomes a failure. Unrelated to this branch (no symbol-move changes); recorded as an amendment, no code change.
