<!-- FORGE:REVIEW-AGENT:concurrency -->
Reviewed-SHA: b608d60b4471a65f0938044f95c6ea2a586e222d

## Concurrency & Race Condition Audit

### Risk Level: LOW

**Scope used**: scoped. I read the whole origin/main..b608d60 diff of `bin/engine-cli.mjs`, `bin/lean/lean.mjs`, `bin/lean/live-reconcile.mjs` and `bin/lean/thin.mjs`, plus the new `bin/lean/live-due.mjs` and the schedd due timer (`bin/lean/schedd.mjs:793-799`) that it now drives. The test files, `devdocs/modules/lean.md` and the CI and DCO workflows were only skimmed; none of them adds shared mutable state.

### Race Conditions Found
| Pattern | Location | Protected? | Confidence | Evidence |
|---------|----------|------------|------------|----------|
| check-then-act (hold) | bin/lean/live-reconcile.mjs:170 | Partly | POSSIBLE | The hold is re-checked on the fresh read, but before `runNamedChecks`; the close comes after it. |
| concurrent reconcile passes | bin/lean/live-reconcile.mjs:210 | No lock | POSSIBLE | schedd due pass and a manual `forgedock close reconcile` can both see no FORGE:VERIFIED marker. |

#### CONC-1: the #6977 hold check is not re-run before the close
`reconcileIssue` checks `isHeld` twice: on `mergedView` and on the fresh `readIssue`. Both checks run before `runNamedChecks(...)`, which spawns each check command with the probe timeout. The FORGE:VERIFIED comment and the `issue close` come after the checks finish. The labels are not read again in between.

**Failure scenario**: an issue names `[check:smoke]`, a slow check. Schedd's due pass reads the issue (no hold) and starts the check. While it runs, an operator adds `forge:hold` to keep the issue open for a manual production check. The check passes, and the reconcile posts FORGE:VERIFIED and closes the issue. This breaks #6977's "an operator hold wins over everything here" for that window. The window is as long as the checks take; with no checks it is a few gh calls.

**Scope**: changed

**Suggestion**: re-read the labels (`isHeld`) right before the verified comment and close.

#### CONC-2: a schedd pass and a manual reconcile can both post FORGE:VERIFIED
New in this range: schedd runs `dueReconcile` → `reconcileLive` on its own (engine-cli.mjs `scheddDue`; the schedd `dueRunning` flag serializes it within the daemon). `forgedock close reconcile` runs the same pass from the CLI with no cross-process lock. Each pass decides `verified = hasVerified(...)` from its own read, then posts the comment and closes. The close is idempotent; the comment is not. Each process also keeps its own `maxClose` budget, so two concurrent passes can close up to 2× the cap.

**Failure scenario**: the operator runs `forgedock close reconcile` while schedd's 15-minute due pass is processing the same open `workflow:merged` issue. Both read it with no marker, and both post `## Live and verified` and close it. The result is a duplicate comment and, at worst, 20 closes in one window instead of 10. There is no data corruption, because the close and the rollup tick are idempotent.

**Scope**: changed (the automatic schedd caller is new; the comment path is pre-existing)

### Checked and safe
- `budget` in `reconcileLive`: one object shared across a sequential `for … await` loop, so there is no concurrent mutation. It is decremented only on the close path (`dryRun` counts too, which is intended).
- `scheddDueGate`: a module-level per-daemon `Map`. The schedd due timer's `dueRunning` guard prevents overlapping callbacks. `g.mark()` runs only after a successful pass, so a failed pass is retried on the next tick.
- thin `checkState(st)`: the new Sets and maps (`excusedChecks`, `checkRuledValid`, `checkIds`) live on the in-memory probe state of one lane process. They are created with `??=` and never deserialized from the artifact (restore rebuilds `st` from `rulings` only), so a Set is never round-tripped through JSON. Ids are assigned in first-seen order inside one async flow.
- #6933 flake re-run in `lean.mjs`: the second `runLightTests` acquires `heavyAcquire("precheck")` the same way the first does.
- `closeMergedIssue({close:false})` and the batch lane-merge path in engine-cli: these are label-only writes (`--add-label workflow:merged`) and idempotent under a retry.

### Protections Searched For
- FOR UPDATE: not applicable (no SQL in scope)
- Redis transactions: not applicable
- Distributed locks: the schedd `dueRunning` in-process guard was found; there is no cross-process lock between schedd and the CLI reconcile
- Idempotency keys: the FORGE:VERIFIED marker (`hasVerified`), checked per pass only

### Asyncio Cancellation Safety
Not applicable (no Python asyncio in scope).

### State Completeness Check
| New Variable | Sibling Variable | Mutation Sites Found | All Sites Updated? |
|-------------|-----------------|---------------------|-------------------|
| checkRuledValid / excusedChecks | ruledValid / dropped | adjudicateDisputes (1 each) | Yes, but check rulings are not persisted, by design: a resumed lane re-adjudicates them |
| budget.left | n/a | reconcileIssue (1) | Yes |

### Files Reviewed
bin/engine-cli.mjs, bin/lean/lean.mjs, bin/lean/live-reconcile.mjs, bin/lean/live-due.mjs, bin/lean/thin.mjs, bin/lean/schedd.mjs (due timer)

---
*Concurrency audit*

<!-- REVIEW-FINDINGS-START -->
<!-- FINDING:CONC-1|POSSIBLE|LOW|bin/lean/live-reconcile.mjs:170|forge:hold re-checked before post-deploy checks run, not before the verified comment and close; a hold added during the checks is ignored -->
<!-- FINDING:CONC-2|POSSIBLE|LOW|bin/lean/live-reconcile.mjs:210|schedd due pass and manual close reconcile have no cross-process lock: duplicate FORGE:VERIFIED comment and doubled close cap -->
<!-- REVIEW-FINDINGS-END -->
