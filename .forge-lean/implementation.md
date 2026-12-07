forge-stamp: issue=6572 contract=5d58eee06bca
### Approach
A `batch.owned` / `lease.held` deferral is now recorded in saved state as an owned wait. The stall evaluator ignores owned waits. A `batch.owned` deferral is uncapped (retry every 60 s), and a fixed-list batch whose pending issues are all `batch.owned` for 2 checks ends `owned-elsewhere`. Re-hosting a hosted batch is capped at one per 30 min, with a log line when the cap blocks a recovery.
### Changes
- `bin/lean/orchestrate.mjs`: `ownedWaits` state (saved and restored), the uncapped owned policy, the cleanup on any other result, and the `owned-elsewhere` end branch (fixed-list only, `!select`).
- `bin/lean/batch-health.mjs`: `evaluateDispatchStall` skips `state.ownedWaits`; `decideStallAction` enforces `MIN_REHOST_GAP_MIN` (30), tunable via `rehostGapMin`, and returns `capped: true`.
- `bin/lean/schedd.mjs`: logs once per ready set when the cap blocks a re-host; `rehostGapMin` option (env `FORGEDOCK_SCHEDD_REHOST_GAP_MIN`).
- Tests: `bin/lean/batch-health.test.mjs`, `bin/lean/orchestrate-owned.test.mjs`, `bin/lean/schedd.test.mjs` (passes a short `rehostGapMin`).
### Acceptance Criteria Status
- R1 ✅ `batch-health.mjs` evaluateDispatchStall `owned` filter; `orchestrate.mjs` ownedWaits set in settle
- R2 ✅ `orchestrate.mjs` owned-elsewhere branch in the main loop
- R3 ✅ the per-batch re-host already existed (#6471); the 30 min cap is in `decideStallAction` and the log line in `schedd.mjs`
- R4 ✅ already delivered on base (`engine-cli.mjs:2144`, `:1632`); this change adds no creation-path code
- A1 ✅ test "a fixed-list batch whose every issue another live batch owns ends owned-elsewhere" in `orchestrate-owned.test.mjs`. It covers the fixed batch ending `owned-elsewhere` with no lane run. It does not test a schedd restart or other batches' lanes, which the per-batch re-host (#6471) already guarantees.
### Verification
- `node --test --test-name-pattern='owned wait' bin/lean/batch-health.test.mjs`: pass. It fails on base: the evaluator returns `dispatch-stalled` for an owned issue.
- `node --test bin/lean/orchestrate-owned.test.mjs`: 9 pass.
- `node --test bin/lean/batch-health.test.mjs bin/lean/schedd.test.mjs`: 122 pass, 0 fail.
- `forgedock conformance check`: PASS. `check precheck`: 17 of 18 commands pass; the failure is the `ci-local` self-test (`spec-markers`), not from this change.
### Notes
- Behaviour change: `batch.owned` no longer counts against the 3-deferral cap.
- The existing #6082 test now expects a re-host after 31 min instead of 4.
- New env var: `FORGEDOCK_SCHEDD_REHOST_GAP_MIN`.
- precheck `spec-markers` failure re-checked: `scripts/symbol-move-ts.test.sh` fails only because CI sets SYMBOL_MOVE_REQUIRE_TS_MORPH=1 and installs ts-morph, absent in this sandbox. Without the flag it passes (12/0). No code in this change touches it; recorded as an amendment in result.json.

### Precheck follow-up
- `scripts/check-spec-bash.test.sh` fails only in `symbol-move-ts.test.sh`: "ts-morph required (SYMBOL_MOVE_REQUIRE_TS_MORPH=1) but SYMBOL_MOVE_TS_NODE_MODULES has no ts-morph".
- This is an environment problem. This host has no `ts-morph` (`node_modules/ts-morph` is absent), and CI installs it into `$RUNNER_TEMP/tsm` (`.github/workflows/check-commands.yml:487`). The branch diff touches only `bin/lean/*`, never `scripts/`.
- `ci-local.test.sh` passes 348 of 348 in the engine's run. The earlier 2 failures did not reproduce.
- I did not install anything. The ts-morph cases are left to CI.

### Precheck follow-up 2
- `ci-local.test.sh` failed once on `4059: invocation 3 queued behind the holder (wait 69ms, want >= 500)`. This is a lock-queue timing assertion that is sensitive to host load, in a script this branch does not touch (only `bin/lean/*` changed).
- Rerun alone: 348 passed, 0 failed. No code change was needed.
