<!-- FORGE:REVIEW-AGENT:spec-cli -->
Reviewed-SHA: b608d60b4471a65f0938044f95c6ea2a586e222d

## Spec/CLI Audit

**Scope used**: scoped. I read every CROSS_PR_FILE line by line, plus the diffs of the unreviewed commits under `bin/**` (live-due, merge-close, merged-park, probe fixSha, reconcile, orchestrate, engine-cli close/schedd wiring, the pool host probe and router). No `commands/*.md` files changed.

### Risk Level: MEDIUM

### SPEC-1: the parseRuling ReDoS fix does not work (CONFIRMED, MEDIUM)
**File:Line**: `bin/lean/thin.mjs:267`
```js
/^(?:[-+>#\s]|\d+[.)])*(?:[*_`]+\s*)?RULING\b[*_`]*\s*[:=\-\u2013\u2014]?\s*[*_`<]*\s*(valid|invalid)(?![\w|/-])...$/i
```
The fix in e53abdf7 / #6981 ("parseRuling prefix without nested quantifiers, CodeQL js/redos") removed the nested quantifier from the prefix. After `RULING`, though, the pattern still has three adjacent optional runs that can all match whitespace: `\s*`, then the optional separator `[:=…]?`, then `\s*`, then `[*_`<]*`, then `\s*`. When `(valid|invalid)` does not follow, V8 tries every way of splitting the whitespace between those runs. That is polynomial (about cubic) backtracking on every line `parseRuling` scans.

**Reproduction (b)**: I ran the regex in node 26 at the PR head:
- `"RULING" + " ".repeat(500) + "x"`: 4.6 s
- `"RULING" + " ".repeat(1000) + "x"`: 8.1 s
- `"RULING" + " ".repeat(2000) + "x"`: 35.3 s

For comparison, a whitespace-only prefix or a trailing tail stays under 1 ms. The input is the adjudicator session's reply (`adjudicateDisputes` → `parseRuling`). That session's prompt embeds the builder's dispute reason and the check output, and both are shaped by repository content. One padded `RULING` line therefore blocks the lane's event loop for seconds to minutes. CodeQL's js/polynomial-redos query would likely still flag this line.

**Failure scenario**: an adjudicator reply containing `RULING` followed by ≥1000 spaces or tabs and no `valid`/`invalid` stalls the thin lane for 8 s or more. The time grows about cubically with the padding.

**Fix**: collapse the post-`RULING` gap into one non-overlapping token. For example, `RULING\b[*_`]*(?:\s|[:=\-\u2013\u2014*_`<])*?(valid|invalid)` won't work as written, so restrict it to a single class run such as `[\s:=\-\u2013\u2014*_`<]*` followed by `(valid|invalid)`. Alternatively, `trim()` and split each line with `indexOf("RULING")` before using a small anchored regex. Add a timing test with 5000 spaces.

**Scope**: changed
**Fix efficacy**: fails
FIX_EFFICACY: fails

### SPEC-2: the selector excludes any issue whose body mentions the marker (LIKELY, LOW)
**File:Line**: `bin/lean/reconcile.mjs` `isMergedOpen`
```js
export const isMergedOpen = (x) => labelNames(x).includes("workflow:merged") || String(x?.body ?? "").includes(AWAITING_RELEASE_MARKER);
```
The marker is only ever posted as a comment (lane note, `close track`, closing-keyword sweep), so the body branch only matches a body that quotes the string. Examples: an issue about this feature, a bug report pasting a note, or a reporter with no write access. Such an issue is dropped from every `--select` batch and counted as "merged awaiting release" indefinitely. Nothing clears it, because the reopen repair only strips the label.

**Failure scenario**: an issue body that says "the FORGE:AWAITING_RELEASE note is wrong when…" is never admitted by a standing selector, and the reason shown is misleading.

**Scope**: changed

### Shell/Exec Injection Findings
| File:Line | Pattern | Tainted Source | Confidence | Evidence |
|---|---|---|---|---|
| none | | | | Every new `gh` call (live-due.mjs, merged-park.mjs, probe.mjs, engine-cli.mjs) passes an argv array to `io.gh`, with no shell. The `--jq` filters interpolate only the constant `AWAITING_RELEASE_MARKER`. The pool host probe spawns `powershell.exe -Command -` with an args array, and the stdin query interpolates only the numeric `seq` id. |

### gh Write/Egress Side Effects
| File:Line | Operation | New or Widened? | Confidence | Evidence |
|---|---|---|---|---|
| bin/engine-cli.mjs makeReconcile | `gh issue close` → `gh issue edit --add-label workflow:merged` | Narrowed | OK | A lane merge no longer closes the issue (#6973). |
| bin/lean/live-due.mjs record() | `gh issue comment` + `--add-label workflow:merged` | New, automated by the schedd due timer | OK | Only for PRs merged into a non-default base whose text has a closing keyword (write access needed to merge), open non-held issues, and no newer trusted note or reopen. Matches the stated purpose. |
| bin/lean/live-reconcile.mjs | close path | Narrowed | OK | Adds held/reopened skips and a `DEFAULT_MAX_CLOSE=10` cap per pass. |

The trust check holds: `fixSha`, `awaitingNoteAt` and `trustedNotes` all filter `FORGE:AWAITING_RELEASE` notes with `isTrustedComment`, so an outside commenter cannot plant a `merged at <sha>` that closes an issue.

### Command-Spec Side-Effect Changes
None. No `commands/*.md` file is in this release.

### Secret Handling
None found. `body?.token` in router.mjs is the existing heavy-slot lease token in an HTTP body, not a credential sent as argv.

### Network/Publish Calls
None found. All egress goes through the `gh` CLI to github.com. Router→agent `/capacity?max_lanes=0` is internal pool traffic.

### Deploy readiness
No new secrets or env vars. The new optional forge.yaml key `deploy.live_release_command` is read from origin/<default> (local fallback). schedd now runs the live release command on every due tick to gate the pass, which is the same trust level as the existing deploy-engine command.

### Files Reviewed
bin/engine-cli.mjs, bin/forgedock.mjs, bin/help-text.mjs, bin/lean/live-due.mjs, bin/lean/live-reconcile.mjs, bin/lean/merge-close.mjs, bin/lean/merged-park.mjs, bin/lean/probe.mjs (fixSha), bin/lean/reconcile.mjs, bin/lean/orchestrate.mjs, bin/lean/thin.mjs (parseRuling), bin/pool/health.mjs, bin/pool/router.mjs, bin/engine/phases.mjs (isTrustedComment)

---
*Spec/CLI audit*

<!-- REVIEW-FINDINGS-START -->
<!-- FINDING:SPEC-1|CONFIRMED|MEDIUM|bin/lean/thin.mjs:267|parseRuling regex still has polynomial backtracking (RULING + 1000 spaces = 8s, 2000 = 35s): the js/redos fix does not work -->
<!-- FINDING:SPEC-2|LIKELY|LOW|bin/lean/reconcile.mjs:1|isMergedOpen excludes any issue whose body merely quotes FORGE:AWAITING_RELEASE from selectors, permanently -->
<!-- REVIEW-FINDINGS-END -->
