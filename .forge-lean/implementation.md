forge-stamp: issue=6526 contract=0ccf9153d861
### Approach
The dispatcher writes a `runner` claim file (pid, host, script, startedAt) in the batch dir. `foreignRunner` reads it as live only when the pid is another live process on this host and its cmdline names the recorded script (reused-pid guard). The schedd add/requeue ops skip the reopen when a foreign live claim exists; resume keeps records instead of requeueing them as lost.
### Changes
- bin/lean/batch.mjs: `foreignRunner`, `store.claimRunner/runnerForeign/releaseRunner`.
- bin/lean/schedd.mjs: add and requeue ops: `reopen` false and `hosted` true when a live runner claim exists.
- bin/lean/orchestrate.mjs: wiring only (+4 lines): claim at start unless a foreign one is live, keep non-adoptable records of a live foreign runner, release at end.
- Tests: batch.test.mjs, schedd.test.mjs, orchestrate-owned.test.mjs.
### Acceptance Criteria Status
- R1 ✅ schedd.mjs add op (`liveRunner`), schedd.test.mjs "live runner claim: add does not reopen"
- R2 ✅ orchestrate.mjs adopt loop (`otherRunner`), orchestrate-owned.test.mjs "live runner claim"
- R3 ✅ the two tests above assert no second launch and no run.interrupted
- R4 ✅ guidance followed
### Verification
- V1 `cd bin/lean && node --test --test-concurrency=1 batch.test.mjs schedd.test.mjs orchestrate-owned.test.mjs`: pass. New tests fail without the schedd.mjs/orchestrate.mjs changes (checked by reverting them).
- forgedock check, conformance check: PASS. Devdocs freshness: not required.
### Notes
New batch file `runner`. A claim from a dead pid, another host or a reused pid is ignored. A second dispatcher resuming beside a live foreign runner leaves its non-adoptable records untouched (it does not requeue them).

## Precheck
spec-markers failure is the host lacking ts-morph for symbol-move-ts.test.sh (SYMBOL_MOVE_REQUIRE_TS_MORPH=1); unrelated to this diff (bin/lean only). Recorded as an environment amendment in result.json.

### Precheck follow-up
The `spec-markers` job's only failure is `scripts/symbol-move-ts.test.sh`: `SYMBOL_MOVE_REQUIRE_TS_MORPH=1` is set but this sandbox has no `ts-morph` (SYMBOL_MOVE_TS_NODE_MODULES unset, no node_modules/ts-morph). It is a toolchain/environment problem, not a code defect: this change touches no file under scripts/ and none of its ts-morph paths. Without the require flag the script passes (12 passed, 0 failed); every other script in that job passed.

### Sibling-list check
`foreignRunner` (bin/lean/batch.mjs) is not a member of the `batchMod` fake in bin/lean/autochildren.test.mjs:94, which holds only the exports `liveElsewhere` calls (`listBatches`, `openBatch`). Recorded under `not_members` in result.json.
