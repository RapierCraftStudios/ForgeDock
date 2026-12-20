<!-- FORGE:REVIEW-AGENT:code-quality -->
Reviewed-SHA: b608d60b4471a65f0938044f95c6ea2a586e222d
## Code Quality Review

**Scope:** scoped mode, bundle PRs 6958 6960 6961 6963 6964 6966 6967 6968 6970 6974 6976 6978 6981. I read the source diff `main...b608d60b` (46 files, +1605/−223) and concentrated on the non-test modules: `bin/lean/{live-due,live-reconcile,merge-close,merged-park,probe,reconcile,orchestrate,lean,thin,design-gate,envgap,mergetrain}.mjs`, `bin/engine-cli.mjs`, `bin/pool/{agent,health,router}.mjs` and the CI workflow edits.

**Verdict:** no blockers. I found 1 LIKELY MEDIUM issue (an interaction between the close cap and the schedd due gate) and 4 POSSIBLE LOW maintainability items.

### QA-1 (LIKELY, MEDIUM): capped closes wait up to 6 h, not 15 min
`live-reconcile.mjs:37` says issues over `DEFAULT_MAX_CLOSE` (10) "close on a later pass (schedd runs every 15 min)". schedd's due callback does fire every `DUE_MS` = 15 min (`schedd.mjs:154`). But the close-once-live pass now sits behind `makeDueGate` (`live-due.mjs:139`): `go = !last || live changed || now - last.at >= DUE_EVERY_MS (6 h)`. After a pass that capped rows, `g.mark()` records the same live SHA, so the next 15-min ticks are no-ops until the live SHA moves again or 6 h pass.

Trace: a release puts 35 merged issues live. Pass 1 closes 10 and caps 25. While the live SHA stays the same, the next passes run at +6 h, +12 h and +18 h. The last issues close about 18 h after release instead of about 45 min. The comment is wrong, and the backlog drains far more slowly than the design says.

Fix: have the gate stay "due" while the last pass returned any `capped` row (for example, `mark({ pending: rows.some(r => r.outcome === "capped") })`), or correct the comment and the cap.

### QA-2 (POSSIBLE, LOW): two copies of the closing-keyword grammar
`live-due.mjs:28` `CLOSING_RE` re-implements `probe.mjs:152` `closesRe(n)`. It has the same keyword set and `owner/repo#` prefix, and adds a capture group. `fixSha` (probe) and `trackClosingMerges` (live-due) must agree on what counts as a closing reference. If one copy changes, for example to accept the `Closes:` colon form differently, the sweep could track a PR that `fixSha` cannot place, or the reverse. Derive both from one exported source.

### QA-3 (POSSIBLE, LOW): reopen and awaiting-note readers duplicated three times
- `live-due.mjs:43` `trustedNotes` and `:48` `lastReopen` re-query the same comments and events endpoints as `merged-park.mjs:45` `awaitingNoteAt` and `merged-park.mjs:23` `eventTimes`.
- `engine-cli.mjs` `makeDispatchCheck` keeps a third `lastReopen`.

The three have slightly different semantics: `awaitingNoteAt` strips the body in jq, while `trustedNotes` keeps it to match `by PR #N`. A future trust or marker change has to be made in three places.

### QA-4 (POSSIBLE, LOW): duplicated runner lambda in the flaky re-run
`lean.mjs:3031` (#6933 re-run) copies the whole `runLightTests({... acquire, run: ({command, timeoutMs, workers}) => {...laneEnv...} })` options object from the first run two lines above. Hoist the options or `run` into a local `const` so a later env or parallelism fix cannot land in only one of them.

### QA-5 (POSSIBLE, LOW): names no longer match behaviour after #6973
In `orchestrate.mjs:613`, `closeOnce` / `reconcile.closeIssue` and the `close-failed` outcome ("close it by hand") are still used. On the lane-merge path the seam now only adds `workflow:merged` and never closes (`engine-cli.mjs` `makeReconcile`). An operator reading `close-failed … close it by hand` would close an issue that is supposed to wait for the live reconcile. Rename to a label or "record merge" vocabulary, and make the give-up text say "add workflow:merged by hand".

### Checked, no finding
- `createHostProbe` (health.mjs): one query in flight via the `inflight` dedupe, the child is unref'd and killed on timeout, and `stop()` resets the reading.
- `freshHost` / `noLanes` gating, and the router's `capacityPath`.
- `mergeCloses` fails closed; the mergetrain treats an old record without `mergeCloses` as no-close.
- `adjudicateOne`: one retry, then the fail-closed fallback to `valid`.
- `chargeChecks` keeps check ids stable by command.
- `designFailures` split by gate.

I saw the `parseRuling` regex (CodeQL js/redos) and left it to the security panel; a fix is already in flight on `fix/thin-parse-ruling-redos`.

<!-- REVIEW-FINDINGS-START -->
<!-- FINDING:QA-1|LIKELY|MEDIUM|bin/lean/live-due.mjs:139|Close cap (10/pass) interacts with the 6 h due gate: capped issues wait until the live SHA moves or 6 h pass, not the 15 min the DEFAULT_MAX_CLOSE comment promises -->
<!-- FINDING:QA-2|POSSIBLE|LOW|bin/lean/live-due.mjs:28|CLOSING_RE duplicates probe.mjs closesRe; the closing-keyword grammar in the sweep and in fixSha can drift apart -->
<!-- FINDING:QA-3|POSSIBLE|LOW|bin/lean/live-due.mjs:43|trustedNotes/lastReopen duplicate merged-park awaitingNoteAt/eventTimes and engine-cli lastReopen (three reopen/note readers) -->
<!-- FINDING:QA-4|POSSIBLE|LOW|bin/lean/lean.mjs:3031|Flaky-check re-run copies the full runLightTests options/run lambda instead of sharing one -->
<!-- FINDING:QA-5|POSSIBLE|LOW|bin/lean/orchestrate.mjs:613|closeOnce/closeIssue/close-failed ("close it by hand") names contradict #6973: the seam no longer closes the issue -->
<!-- REVIEW-FINDINGS-END -->
