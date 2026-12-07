forge-stamp: issue=6526 contract=-
**Verdict**: CONFIRMED
**Confidence**: high
**Severity**: high (duplicate dispatch: same issue can run twice; ~65 s serial requeue; wave latency)
**Task Type**: bug
### What Was Claimed
`orchestrate --add` on a batch hosted by a live foreground runner reopens it through the schedd (a second dispatcher). Its resume requeues the first runner's freshly admitted lanes as lost.
### What We Found
- bin/lean/schedd.mjs:420-423: `reopen` is gated only on `!hosted.has(id) && !starting.has(id)`. A foreground runner is not in the schedd registry, so `hostBounded --resume` runs.
- bin/lean/schedd.mjs:429-433 (`requeue` op): same gate (sibling).
- bin/lean/orchestrate.mjs:383,1625-1635,1638-1640: every persisted `runRecs` entry is adopted or requeued on resume. A record with no pid/handle/remote (admitted, `onStart` not yet fired, orchestrate.mjs:1581-1596) takes the "no adoptable pid or handle" path (1660-1661) and `requeueLost` writes `run.interrupted` (1631).
- bin/lean/orchestrate.mjs:568-571 (`save`): state.json holds no dispatcher pid; bin/lean/batch.mjs has no runner claim (only hold/pause ownerPid, batch.mjs:148-149, and lane liveness `isLaneAlive`, batch.mjs:455).
- bin/lean/schedd.test.mjs:316 and :290 pin the legit reopen of a finished unhosted batch; :513 pins "runner counts as hosted" for schedd-hosted runs.
### Root Cause
No durable record of which process dispatches a batch. The schedd treats a batch outside its registry as unhosted, and resume trusts every persisted running record as abandoned.
### Affected Files
- bin/lean/batch.mjs (runner-claim helpers: write/read/clear/alive with pid-reuse guard; also the grace predicate)
- bin/lean/schedd.mjs (add and requeue ops: no reopen when a live foreign runner claim exists)
- bin/lean/orchestrate.mjs (hotspot, 2724 lines: wiring only; write claim at start, clear at end, call helper in the adopt loop)
- tests: bin/lean/batch.test.mjs, bin/lean/schedd.test.mjs, bin/lean/orchestrate-owned.test.mjs
- Enumerating tests: no new file in bin/lean, so the literal sibling-name lists (batch.test.mjs:36, checks.test.mjs:215, etc.) stay valid; batch.test.mjs is run in validate.
### Sibling Sweep
- schedd `requeue` op (same gate); CLI `--resume` of a live foreground batch (a second dispatcher); gc-orphans/findUnhosted (schedd.mjs ~115-131) ignore a foreground runner (progress age only).
### History
- Add reopen: #4687/#5000/#4917 (schedd.mjs:419 comment); #6197 re-host when stale; requeueLost from #4504 (285d2f086) and #5204. No prior fix for a foreground owner.
### Recommendation
Add a runner claim file (pid, host, startedAt) written by the dispatcher at start and removed at end. Alive check: kill(pid,0) plus /proc cmdline guard (reuse `isLaneAlive`) and same host. Schedd add/requeue: when a live claim exists whose pid is not this schedd, only write the file (reopened:false, hosted:true). In the adopt loop: when the claim owner is a live pid other than this process, or the record is younger than a grace constant, keep the record (no requeue, no `run.interrupted`). Logic lives in batch.mjs; orchestrate.mjs gets an import and calls.
### Related Issues
#6197, #6209, #5000 (earlier reopen/resume work); none open.
### Test plan
- schedd.test.mjs: batch with a live runner claim (test pid) and a finished state; op add returns reopened:false, add file written, runBatch not called. Red on live: reopened true.
- orchestrate-owned.test.mjs: resume with a fresh no-pid running record and a live foreign claim yields no run.interrupted and no requeue; an old record with a dead claim is still requeued.
- batch.test.mjs: claim write/read/clear; dead pid and reused pid (cmdline mismatch) read as not alive.
