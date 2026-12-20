<!-- FORGE:REVIEW-AGENT:security -->
Reviewed-SHA: b608d60b4471a65f0938044f95c6ea2a586e222d

## Security & Code Quality Scan (staging → main, release/20261220-1)

### Risk Level: MEDIUM (no blocker)

**Scope used**: scoped. Full diff of CROSS_PR_FILES (engine-cli, lean.mjs merge/close paths, live-reconcile, thin) plus the unreviewed commits' new or changed code: live-due.mjs, merge-close.mjs, merged-park.mjs, mergetrain.mjs, reconcile.mjs, probe.mjs `fixSha`, design-gate.mjs, envgap.mjs, pool agent/health/router. Deploy wiring: `.github/workflows/ci.yml` and `dco.yml`.

### Checked, no finding
- **dco.yml `pull_request_target` → `pull_request`**: a security improvement. The job keeps `contents: read` and `persist-credentials: false`, and it gets no secrets. Attacker-controlled commit metadata is still read through separate `git log --format` calls.
- **ci.yml**: PRs into staging now run CI. The concurrency key falls back to `github.ref` for push events. No new secrets or permissions.
- **jq/gh argument construction** (live-due `trustedNotes`/`lastReopen`, merged-park `awaitingNoteAt`): only the constant marker string is interpolated, and every argument goes through argv (no shell). Issue and PR numbers are checked with `Number.isSafeInteger` in `close track`.
- **Trust of FORGE:AWAITING_RELEASE comments**: every comment reader (`awaitingNoteAt`, live-due `trustedNotes`, probe `fixSha`, engine-cli dispatch check) filters with `isTrustedComment`, so an untrusted commenter cannot forge "merged, awaiting release" or a `merged at <sha>`.
- **`deploy.live_release_command`** (new plain forge.yaml key): it is read from `origin/<default>` (local forge.yaml only as a fallback), which is the same trust level as the existing `deploy.engine` key. schedd now runs it once per due tick through `makeDueGate`; it is a read command, not a production mutation.
- **Close side effects × frequency**: the live reconcile closes at most `DEFAULT_MAX_CLOSE = 10` issues per pass. It is idempotent (a FORGE:VERIFIED for the live SHA is not re-posted), skips held and reopened issues, and the gate runs a full pass only when the live SHA moves or after 6 h.
- **thin `parseRuling` regex (CodeQL js/redos fix)**: the alternatives in the prefix are disjoint (`\d+[.)]` needs a terminator), so there is no exponential backtracking. The worst case is polynomial on long whitespace runs in a single line of the adjudicator's reply, which is acceptable.
- **envgap `POLICY_TEST_RE`**: every quantifier between words is bounded (`{0,60}`/`{0,80}`), so no ReDoS.
- **pool `createHostProbe`**: the PowerShell stdin query interpolates only an integer sequence id. `/capacity?max_lanes=0` only turns probing off while no lane is running or launching: `launch` increments `launching` before `freshHost`.

### Findings

#### SEC-1 — CONFIRMED MEDIUM — `bin/lean/reconcile.mjs:33`: the marker in an untrusted issue body silently drops the issue from every selector batch
```js
export const isMergedOpen = (x) => labelNames(x).includes("workflow:merged") || String(x?.body ?? "").includes(AWAITING_RELEASE_MARKER);
```
**Evidence**: `selectArgs` fetches `body`, and `parseSelected` (line 42) drops every row where `isMergedOpen` is true. The body check has no trust filter and no anchoring, even though every comment-side reader of the same marker requires `isTrustedComment`. The live reconcile does not pick these issues up either, because `openMerged` lists issues by the `workflow:merged` label. An issue whose body only *mentions* the marker is therefore neither worked nor closed.
**Failure scenario**: #6982 is open now, labelled `bug` only (no `workflow:merged`), and its body quotes `FORGE:AWAITING_RELEASE` while describing the defect. A `--select` batch that matches it drops it as "merged awaiting release" and never dispatches it. Nothing ever closes it, and the only signal is the `N merged awaiting release` count in `--status`. Anyone who can write an issue body can do the same to any issue they file or edit.
**Fix direction**: match only the label. If a body signal is needed, accept only a full-line `<!-- FORGE:AWAITING_RELEASE -->` sentinel in a body whose author is trusted.
**Scope**: changed

#### SEC-2 — POSSIBLE MEDIUM — `bin/lean/thin.mjs:473`: an LLM ruling, fed builder-controlled text, can waive a failing declared check at the lane merge gate
```js
if (ruling === "invalid") { delete out.standing[id]; cs.checkRulings[chk.command] = "invalid"; cs.excusedChecks.add(chk.command); out.invalid.push(id); }
```
**Evidence**: `chargeChecks` leaves excused commands out of `checkFail` both in the probe rounds and in `thinRecheck`/`thinProbeRound` (lean.mjs:3161), and those feed `thinVerify` and the forgedock/verify check-run. The adjudicator prompt contains the builder's free-text `reason` and the check output, which the builder's own code can shape. The "fail closed on unparsed" path (#6969) covers garbled replies but not a persuaded one.
**Failure scenario**: a builder whose change breaks `npm test` replies `DISPUTE check1: flaky, environment timeout…`, and its code prints an `ETIMEDOUT` line on failure. The adjudicator rules `invalid`, the check is excused for the rest of the lane, and in a `verify.mode: local` repo the lane can merge a red test into staging. CI on the staging push and the release CI-green gate still catch it, so the result is a red staging rather than a red release. Rated POSSIBLE because I did not trace whether every lane mode also waits on GitHub CI for the lane PR (ci.yml now runs on PRs into staging).
**Scope**: changed

#### SEC-3 — POSSIBLE LOW — `bin/lean/live-due.mjs:27`: the hand-merge closing-keyword sweep tracks negated or quoted references
```js
const CLOSING_RE = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?\s+(?:([\w.-]+\/[\w.-]+))?#(\d+)(?!\d)/gi;
```
**Evidence**: `trackClosingMerges` applies the regex to the whole title and body of every merged non-default-base PR from the last 14 days. A match gets `workflow:merged` and a trusted FORGE:AWAITING_RELEASE note, and the live reconcile auto-closes the issue once that commit is live.
**Failure scenario**: a hand PR into staging says "this does not fix #123 (follow-up needed)". The sweep tracks #123, and #123 is closed as "Live and verified" after the next release. GitHub's own keyword parsing has the same weakness on default-branch merges, so this is parity, not a regression. Merging requires write access.
**Scope**: changed

### Files Reviewed
.github/workflows/ci.yml, .github/workflows/dco.yml, bin/engine-cli.mjs (makeReconcile, makeDispatchCheck, scheddDue, closeReconcileFromCli), bin/forgedock.mjs, bin/lean/live-due.mjs, bin/lean/live-reconcile.mjs, bin/lean/merge-close.mjs, bin/lean/merged-park.mjs, bin/lean/mergetrain.mjs, bin/lean/reconcile.mjs, bin/lean/probe.mjs (fixSha), bin/lean/thin.mjs, bin/lean/lean.mjs (thin merge gate, close paths), bin/lean/design-gate.mjs, bin/lean/envgap.mjs, bin/lean/engine-filed.mjs, bin/pool/agent.mjs, bin/pool/health.mjs, bin/pool/router.mjs, bin/engine/phases.mjs (isTrustedComment)

---
*Automated security & quality scan*

<!-- REVIEW-FINDINGS-START -->
<!-- FINDING:SEC-1|CONFIRMED|MEDIUM|bin/lean/reconcile.mjs:33|isMergedOpen trusts the FORGE:AWAITING_RELEASE marker in any issue body, silently excluding issues such as #6982 from selector batches while nothing closes them -->
<!-- FINDING:SEC-2|POSSIBLE|MEDIUM|bin/lean/thin.mjs:473|An LLM adjudicator fed builder-controlled reason and output can permanently excuse a failing declared check at the thin lane merge gate -->
<!-- FINDING:SEC-3|POSSIBLE|LOW|bin/lean/live-due.mjs:27|The closing-keyword sweep tracks negated or quoted refs (does not fix #N), which later auto-close unrelated issues when live -->
<!-- REVIEW-FINDINGS-END -->
