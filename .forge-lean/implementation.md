forge-stamp: issue=6471 contract=407658d60f22
### Approach
Stall recovery of a hosted batch now stops and resumes only that batch's runner instead of self-stopping the daemon.
### Changes
- bin/lean/schedd.mjs: hosted entry keeps its AbortController and run promise; new rehostBatch (diagnosis log, abort that runner, wait up to stopMs, host --resume); in-memory per-batch floor (rehostAt); restartForStall/selfStop removed from the stall path.
- bin/lean/batch-health.mjs: decideStallAction returns "rehost" for a hosted stall; decision text updated.
- bin/lean/batch-health.test.mjs, bin/lean/schedd.test.mjs: renamed action, updated #5806 test, new #6471 regression (two batches, only the wedged one re-hosted).
### Acceptance Criteria Status
- R1 ✅ schedd.mjs rehostBatch / watchPass rehost branch; per-batch backoff + cap kept (batch-health.mjs decideStallAction)
- R2 ✅ schedd.test.mjs #6471 (sibling signal not aborted, not re-hosted)
- R3 ✅ rehostBatch "stall diagnosis" log line (pending, running, retry-waiting, gates)
### Verification
- V1 cd bin/lean && node --test schedd.test.mjs batch-health.test.mjs: 118 pass, 0 fail. The new test was not run against the base (base never re-hosts one batch), so fails-without-fix is unverified.
- forgedock conformance check and check precheck: PASS.
### Notes
No formatter is configured. The `restartForStall` option of startDaemon is removed. The root cause of the production backoff failure was not found; the in-memory floor guards against it.

### Precheck note
spec-markers fails only in the ci-local FIFO-slot wall-clock tests (4057/4059), which vary run to run under host load and do not touch bin/lean. Recorded as amendment A1.
- Precheck (scripts/check-spec-bash.test.sh via ci-local): first run failed 3 asserts in scripts/ci-local.test.sh (4059 negative wait values, a wall-clock jump under host load); that file alone then passed 342/0. A rerun failed in the symbol-move test: "ts-morph required ... SYMBOL_MOVE_TS_NODE_MODULES has no ts-morph", a missing toolchain dependency in this worktree. Neither touches the changed files (bin/lean/*); not worked around (no installs).

## Precheck failure (spec-markers)
symbol-move-ts.test.sh fails only because ts-morph is absent on this host while required by env; unrelated to this branch (recorded as amendment A2). No code change.
