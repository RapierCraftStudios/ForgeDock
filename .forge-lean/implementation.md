forge-stamp: issue=6517 contract=c83e4346bc08
### Approach
Keep a standing order alive through a tripped breaker, and stop counting a quarantined agent's errors on the batch breaker when placement callbacks exist.
### Changes
- bin/lean/orchestrate.mjs: dropped `!tripped` from the standing-order idle nap; `breakerClearable` accepts `reconcile`; `hostSignature` returns `credential`; `noteEngineError` skipped for quarantined agent-scoped errors when `quarantineAgent` is given; the transport-cooldown breaker clear now `continue`s so the admission pass re-runs (otherwise the pending match was skipped as unrunnable).
- bin/lean/orchestrate-reconcile.test.mjs, bin/lean/orchestrate-envhold.test.mjs: two #6517 tests.
- devdocs/decisions/standing-order-idle-breaker-6517.md: decision record (freshness check; added by amendment).
### Acceptance Criteria Status
- R1 ✅ orchestrate.mjs:2260 (idle nap), :2481 (breakerClearable)
- R2 ✅ orchestrate.mjs:204, :1359
- R3 ✅ orchestrate-reconcile.test.mjs:111
- R4 ✅ orchestrate-envhold.test.mjs (#6517 test)
### Verification
- V1 node --test reconcile/envhold/cancel/clear-breaker: 78 pass, 0 fail. The two #6517 tests fail on the base orchestrate.mjs (0 pass, 2 fail) and pass with the fix.
- conformance check and check precheck: PASS (2 CI jobs unrunnable here). No formatter script exists; eslint on the 3 files is clean.
### Notes
Without `quarantineAgent` the batch breaker still counts a persistently sick agent after bounded requeues (envhold test pins it).

## Precheck follow-up
spec-markers precheck failure is environmental (symbol-move-ts.test.sh needs ts-morph, absent locally); unrelated to this diff. No code change; recorded as an amendment in result.json.
### Precheck follow-up
The "Spec marker / placeholder check" job failed only in `scripts/symbol-move-ts.test.sh` ("ts-morph required (SYMBOL_MOVE_REQUIRE_TS_MORPH=1) but SYMBOL_MOVE_TS_NODE_MODULES has no ts-morph"). `ts-morph` is not installed in this sandbox (no `node_modules/ts-morph`), so this is an environment gap, not a code defect. This change touches no script, spec or TS code: `git diff --name-only origin/staging...HEAD` lists only bin/lean/orchestrate*.mjs and a decision record. Run directly, `bash scripts/symbol-move-ts.test.sh` gives 12 passed, 0 failed; the ts-morph cases are skipped. Every other test in that job passed. The job should be run where ts-morph is available.
