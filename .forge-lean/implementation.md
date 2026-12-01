forge-stamp: issue=6374 contract=65d3846f3810
### Approach
Per-test key = sha256(command, test, node version, repo lock/config hash, content of the test and its transitive named files). Only passes are stored; tests that scan the tree have no key and always run.
### Changes
- scripts/ci-local/testcache.mjs: new cache (closureOf, testKey, filterCached, recordPasses, testCache CLI).
- scripts/ci-local/cli.mjs: `test-cache filter|record`, `--tests`, `--test-cache`, `--test-cache-dir`.
- scripts/ci-local/select.mjs: `--test-cache` reports cached/uncached selected tests.
- scripts/ci-local/testcache.test.mjs: regression tests.
### Acceptance Criteria Status
- R1 ✅ scripts/ci-local/testcache.mjs:66-80 (hit on unchanged key), tests in testcache.test.mjs
### Verification
- node --test testcache.test.mjs parallelism.test.mjs: 7 pass; new test fails without the fix (module absent).
- bash scripts/ci-local.test.sh: 336 pass (one timing-sensitive 4059 case failed once, passed on rerun).
- conformance check: PASS.
### Notes
Cache dir defaults to ~/.forge/ci-local/tests. The run.mjs step cache is untouched.
### Precheck failure (spec-markers fallback set)
Only symbol-move.test.sh failed: libcst is missing on this host and the test requires it (SYMBOL_MOVE_REQUIRE_LIBCST=1). The branch does not touch symbol-move or its inputs, so no code change was made. Recorded as amendment A1 in result.json. Every other suite in the set passed, including ci-local.test.sh (336/0).
### Precheck follow-up
Precheck failed only in scripts/symbol-move.test.sh: libcst is missing on this host while CI sets SYMBOL_MOVE_REQUIRE_LIBCST=1 (`python3 -c "import libcst"` fails). Environmental and unrelated to this branch's files; every other suite in the step passed (ci-local.test.sh 336/0). No code change; recorded as an environment-failure amendment. I did not install libcst, per the toolchain rule.

## Stale sibling-list check (bin/lean/testengine.test.mjs:242)
`testcache` (scripts/ci-local) is not a member of any list in that test. It exercises the forgedock tests engine select/recall CLI and never enumerates scripts/ci-local modules. Recorded in result.json `not_members`. `node --test bin/lean/testengine.test.mjs` passes (36/36).
