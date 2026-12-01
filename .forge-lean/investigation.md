forge-stamp: issue=6205 contract=-
**Verdict**: CONFIRMED
**Confidence**: medium
**Severity**: P1 (capacity waste and operator toil, no data loss)
**Task Type**: feature

### What Was Claimed
Lane states hold / held / hold-alert / hold-expired / paused are separate row outcomes with separate files, so ~4k rows, ~45 operator interventions/day, and 84.7% of idle capacity was "hold". Wanted: one `parked{reason, auto_clear}` state, release freezes gate merge only (not admission), owner scope = priority classes (#5856), state in GitHub FORGE:STATE.

### What We Found
- Five different outcome strings are emitted from one function family: `hold`/`release`/`hold-expired`/`hold-alert` (bin/lean/orchestrate.mjs:1890-1957, refreshHeld), `pause`/`unpause`/`pause-expired` (orchestrate.mjs:1887-1900, refreshPause), `held` (orchestrate.mjs:640,947,1162,1957: env hold, dependency root, engine-change wait, base wait), `paused` for quota (orchestrate.mjs:1292).
- Each has its own storage: `hold`, `hold-info`, `pause` files in the batch dir (bin/lean/batch.mjs:355-395), env hold in the row `envHold` (devdocs/decisions/5805), none in GitHub except the dispatcher `suspend` marker (bin/engine-cli.mjs:1462-1466, FORGE:STATE) used only for kept sandboxes.
- Each has its own auto-clear: expiry (`expireHolds` batch.mjs:371, `expirePause`), dependency closing (HOLD_ROOT, orchestrate.mjs:164), quota `resumeAt`, env change. None is a typed field.
- Consumers key on the raw strings: bin/stats/weekly.mjs:107-148, bin/lean/reconcile.mjs:65, bin/lean/batch.mjs:223, bin/lean/batch-health.mjs:69, bin/engine-cli.mjs:2616.
- Release freeze affects admission: `githubPause` (bin/lean/intake.mjs:29-45, consumed at bin/lean/issuewatch.mjs:755-761) stops claims while an intake pause, ledger release or release/train/hotfix PR exists. The merge-only gate already exists as `releaseMergeHold` (bin/lean/release-merge-hold.mjs, devdocs/decisions/5709-release-merge-hold.md), polled before `gh pr merge` in bin/lean/lean.mjs, but intake pause still gates admission as well.
- No `parked` lane state exists (grep: only unrelated `parked:<code>` labels, bin/engine/outcome-codes.mjs:278).

### Root Cause
Hold-like conditions grew one at a time (#4592 hold, #5469 expiry, #5975 pause, #5805 env hold, #5031 base wait, quota pause), each with its own outcome name, store and clear rule. There is no single typed model, so stats and operators count them separately and freezes reuse the admission pause.

### Affected Files
- new bin/lean/parked.mjs (pure: `parkedOf(row|hold|pause)` -> `{reason, auto_clear, since}`; reason enum: operator-hold, operator-pause, dependency, env, base-wait, quota, kept-for-adopt, release-freeze)
- bin/lean/orchestrate.mjs (attach `parked` to the existing rows; keep outcome strings for compatibility)
- bin/engine-cli.mjs (suspendMarker :1462 writes `parked` into FORGE:STATE alongside/replacing `suspend`)
- bin/lean/intake.mjs (freeze reasons no longer block admission; merge gate only)
- bin/stats/weekly.mjs (bucket by `parked.reason`)
- devdocs/modules/lean.md (+ decision doc)

### Sibling Sweep
Same class: `kept-for-adopt` suspend (lean.mjs:1158, execution.mjs:729), release-conductor `held` end (release-conductor.mjs:106), plan-validate-live `held` edges (scripts/plan-validate-live.mjs:36) which are a different domain, leave them.

### History
Incremental: #4592, #5162, #5469, #5805, #5975, #6008. Source tracking #6199; related #5856 (priority reservations, closed, conformance omission noted). No prior fix of this issue.

### Recommendation
Deliver incrementally and compatibly: add the typed `parked` field and one derivation function, write it to FORGE:STATE, make stats count by it, and stop intake/freeze from gating admission (merge gate only). Do not rename existing outcomes in this change (readers list above). Priority-class owner scope depends on #5856 semantics; record as guidance/defer.

### Related Issues
#6199 (parent), #5856, #5469, #5975, #5805, #6008.

### Test plan
New bin/lean/parked.test.mjs: each legacy hold/pause/held/quota row maps to one reason plus auto_clear; stats bucket sums equal; writeState carries `parked`; githubPause with a release PR does not block admission but releaseMergeHold still holds merge. Red on base because parked.mjs does not exist.
