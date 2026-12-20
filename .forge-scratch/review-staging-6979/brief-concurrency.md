---
user-invocable: false
install: core
---
<!-- SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios -->
<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->

# Shared Review Protocols

This file contains the shared protocols that ALL review agents must follow.
It is read alongside individual persona files during Phase 3C agent dispatch.
Canonical source: `docs/spec/review-protocol.md` — sync changes there first.


## Per-Agent Input Scoping

**Each domain agent receives only the diff slice relevant to its domain**, not the full PR changeset. The orchestrator (Phase 3C of `review-pr.md`) pre-computes these slices and substitutes `# No diff blocks for this domain in the review range.
` in each agent's prompt before dispatch.

**Rationale**: Passing the full changeset to every agent inflates per-child input cost on large PRs. A billing agent reviewing auth code produces noise, not signal. Scoped inputs reduce cost and improve focus.

**Empty slice rule** (forge#4573): if a domain's file pattern matches nothing in the PR, its slice is a one-line note, never a copy of the full diff (that duplicated the whole diff across domains). Slices hold whole file blocks only: a file too large for the slice is listed as `# OMITTED` at the top and read from the head checkout. A staging brief may carry a pointer to the slice file instead of the text when the slice is large; read that file with bounded `grep`/`sed -n`.

**Security agent exception**: The General Security agent ALWAYS receives the full diff — security vulnerabilities are cross-cutting and cannot be safely scoped to a file-path filter.

## Tool-Result Truncation Discipline

All tool results consumed by agents — including diff slices, file reads, and command outputs — are capped at **~100K characters**. This mirrors the runner's built-in 100K-char tool-result cap (`bin/runner.mjs`).

**Agents must NOT re-fetch `gh pr diff` in full** — use the pre-supplied `# No diff blocks for this domain in the review range.
` instead. If an agent needs to read a specific file in full (e.g., to trace an import), cap the read at the relevant section using `head -N` or `sed -n 'X,Yp'`. Never pipe unbounded command output into context without a `| head -N` guard.

Rationale: agents receiving oversized context perform worse, not better — attention dilutes across irrelevant content, and token limits risk truncating the structured findings block that the triage phase depends on.

## File-Backed GitHub Write Integrity

When staging a body for `gh issue create|edit` or `gh pr create|comment` with `--body-file`, use the session scratchpad (or a repo-relative scratch directory) rather than a generic path under shared `/tmp`; native Windows `gh` may not resolve Git Bash `/tmp` reliably. The filename must contain the issue or PR number and an agent-unique token, and `mktemp` must add a random suffix. Add exactly one caller-chosen marker to the body: `<!-- FORGE:BODY-INTEGRITY:<entity>_<role>_<agent-token> -->`.

Immediately after the write, re-read the issue, PR, or posted comment and assert that it contains that exact marker. Treat a missing marker as a hard error and stop. A unique filename reduces collision risk, but only the read-back detects another agent's plausible-looking content being posted in its place; do not rely on a visual review. The `/issue` programmatic contract performs this assertion for its `--body-file` callers.

## File Resolution Discipline

Pipeline agents MUST NOT use `find` (unbounded or filesystem-wide) to locate protocol files, persona templates, or verification scripts under any circumstances. If a `Read` or `bash` invocation of an expected pipeline file fails (e.g. because `$FORGE_HOME` is unset and the path degraded to a root-anchored form), that is never a reason to search the filesystem — it means the deterministic fallback chain the orchestrator already computed (`$FORGE_HOME` → `$REPO_PATH` → documented last-resort) was exhausted. Stop and report the failure (or fall through to the orchestrator's documented FATAL/hard-stop behavior — see `commands/review-pr.md` Phase 3C `TEMPLATE_BASE` guard) instead of improvising a `find /`-style search. A filesystem-wide `find` on an unset variable is the exact failure mode that produced runaway orphaned processes in production (see forge#1984, forge#2035). <!-- Added: forge#2035 -->

---

## SELF-REVIEW MODE (build-time, local diff) <!-- Added: forge#3971 -->

`work-on:build` Phase B5.6 runs the same domain personas on the builder's staged diff before any PR exists, so the builder can fix adversarial-completeness findings while the plan and code are warm. The personas, the Evidence-Based Review Protocol (sections 1-7) and the Structured Findings Protocol apply unchanged; only the transport differs. This mode is entered only when the dispatch prompt says `MODE: SELF-REVIEW`. It is never the official review and never satisfies a review gate.

**Inputs the dispatcher supplies**: `concurrency` (the marker domain), `[ISSUE_NUMBER]`, `RapierCraftStudios/ForgeDock`, `[WORKTREE_PATH]`, `[PR_BASE]`, `[TREE_HASH]` (the staged tree, `git write-tree`), and `# No diff blocks for this domain in the review range.
` (the slice of `git diff --cached origin/[PR_BASE]`, scoped exactly as in Per-Agent Input Scoping; the Security agent gets the full diff).

**Substitutions** (persona text that names a PR still applies, translated):
- No `gh pr *` call is ever made: there is no PR. Read the slice from `# No diff blocks for this domain in the review range.
` (materialize `SLICE_FILE` with the same heredoc, using `[ISSUE_NUMBER]` and `concurrency` in the path in place of `6979` and the SHA), and list changed files with `git -C "[WORKTREE_PATH]" diff --cached --name-only "origin/[PR_BASE]"` wherever a persona runs `gh pr diff 6979 --name-only`. Reads of other repo files happen inside `[WORKTREE_PATH]` with the usual bounded-output rules.
- No `Reviewed-SHA` staleness check. The pin is the tree: include exactly one line `Tree: [TREE_HASH]` (outside the marker) in the persisted body.
- Persist Before Post still applies, but the post is `gh issue comment [ISSUE_NUMBER] -R RapierCraftStudios/ForgeDock --body-file "$REVIEW_BODY_PATH"`, never `gh pr comment`.

**Marker**: the body carries exactly one `<!-- FORGE:SELFREVIEW-AGENT:{domain} -->` marker and NEVER a `FORGE:REVIEW-AGENT` marker or any other FORGE phase marker. `/review-pr`, `scripts/review-finalize.sh` and `scripts/verify-phase-trail.sh` match only `FORGE:REVIEW-AGENT:*`, so a self-review comment never counts as a panel member or as review evidence.

**Findings**: the same `<!-- REVIEW-FINDINGS-START -->` block, the same prefixes, confidence, severity, `**Failure scenario**` and `**Scope**` rules. Report the full list, including POSSIBLE and LOW (the builder acts only on CONFIRMED and LIKELY at MEDIUM or above and records the rest). Return the verdict and one line per finding to the dispatcher as usual; completion is read from the posted comment's `Tree:` line, not from a notification.

**Do not**: edit any file, run `git add`/`git commit`/`git push`, post a verdict, label, or review marker, or create issues. A self-review agent is read-only.

---

## Evidence-Based Review Protocol (ALL Agents Follow) <!-- allowlist:check-protocol-restatements -->

Every agent MUST follow this protocol:

### 1. Start From the PR Diff

**Input scoping**: You have been given a pre-computed diff slice containing only the files relevant to your domain (`# No diff blocks for this domain in the review range.
`). Do NOT re-fetch `gh pr diff 6979` in full — use the slice provided. This is capped at ~100K chars, mirroring the runner's tool-result limit.

```bash
# Verify review is still current before reading diff
CURRENT_SHA=$(gh pr view 6979 --json headRefOid --jq '.headRefOid')
if [ "$CURRENT_SHA" != "b608d60b4471a65f0938044f95c6ea2a586e222d" ]; then
    echo "WARNING: PR HEAD changed during review. Review may be stale."
    echo "Review pinned to: b608d60"
    echo "Current HEAD: $(echo $CURRENT_SHA | cut -c1-7)"
fi

# List files in your domain slice
gh pr diff 6979 --name-only

# Materialize the pre-computed domain diff slice supplied by the orchestrator.
# Persona greps below read "$SLICE_FILE" -- they never re-fetch the full diff.
# Deterministic path (PR + reviewed SHA + domain): every Bash call is a fresh shell, so later fences
# re-declare this exact line instead of relying on a variable set here.
SLICE_FILE="${TMPDIR:-/tmp}/forge-slice-6979-b608d60-concurrency.diff"
rm -f "$SLICE_FILE"
cat > "$SLICE_FILE" <<'FORGE_SLICE_EOF'
# No diff blocks for this domain in the review range.

FORGE_SLICE_EOF
```

**Later fences**: persona fences that read `$SLICE_FILE` re-declare the identical `SLICE_FILE=` line above and guard it with `[ -f "$SLICE_FILE" ] || { echo "SLICE_FILE missing ..." >&2; exit 1; }`. The guard tests existence, not size, so a legitimately empty slice still takes the fallback below while a lost path fails loudly instead of reporting a false clean scan.

**Empty or truncated slice**: if the slice is empty or ends mid-hunk, read the specific changed files with bounded reads (`sed -n 'X,Yp'`, `head -N`) — never fall back to fetching the full PR diff.

**Tool-result truncation**: When reading individual files or running commands for deeper investigation, always cap output: `cat file.py | head -200`, `grep ... | head -50`. Never pipe unbounded output into context.

**Hot-spot prior**:
bin/engine-cli.mjs — HOT (666 commits/90d)
bin/forgedock.mjs — HOT (171 commits/90d)
bin/help-text.mjs — HOT (30 commits/90d)
bin/lean/batch.test.mjs — HOT (160 commits/90d)
bin/lean/conformance.e2e.test.mjs — HOT (18 commits/90d)
bin/lean/lean.mjs — HOT (974 commits/90d)
bin/lean/lean.test.mjs — HOT (832 commits/90d)
bin/lean/orchestrate-reconcile.test.mjs — HOT (15 commits/90d)
bin/lean/orchestrate.mjs — HOT (364 commits/90d)
bin/lean/probe.mjs — HOT (15 commits/90d)
bin/lean/release-review.mjs — HOT (59 commits/90d)
bin/lean/release-review.test.mjs — HOT (48 commits/90d)
bin/pool/agent.mjs — HOT (123 commits/90d)
bin/pool/router.mjs — HOT (96 commits/90d)
devdocs/modules/lean.md — HOT (1586 commits/90d)
devdocs/modules/pool.md — HOT (58 commits/90d)
docs/CONFIG.md — HOT (481 commits/90d)


If a file you are reviewing is listed above as a hot-spot, apply deeper scrutiny to it — high historical churn correlates with defect density. Prefer tracing that file's full code paths (Evidence-Based Review Protocol §2) over a quick pattern scan, and weight ambiguous findings in hot-spot files toward LIKELY rather than POSSIBLE.

### 2. Dynamic Exploration
- From each changed file, follow imports and function calls
- Trace data flows across service boundaries (API → Redis → Worker)
- Search for related code: `grep -rn "function_name" services/`

### 3. Validation Before Reporting

| Confidence | Criteria | Action |
|------------|----------|--------|
| **CONFIRMED** | Traced the full code path, found specific lines proving the bug | Report as blocking — P1 issue |
| **LIKELY** | Code pattern suggests issue but mitigations might exist elsewhere | Report with caveat — P2 issue |
| **POSSIBLE** | Suspicious pattern but couldn't trace the full flow | Report as informational — P3 advisory (non-blocking) |
| **UNFOUNDED** | Looked for the issue but found mitigations/correct handling | Do NOT report |

### 3.5 REPRODUCTION GATE — Required Before CONFIRMED Classification

**MANDATORY**: Before classifying any finding as CONFIRMED, you MUST document one of the following forms of reproduction evidence in your report. A pattern match alone is not sufficient.

**Acceptable reproduction evidence (one of)**:
- **(a) Full code path trace**: List the execution chain from PR-changed code to the failure point. Minimum: 3 steps with specific file + line for each. Example: `src/api/routers/billing.py:142 → credits.py:check_balance():87 → returns None → caller at billing.py:148 raises AttributeError`. The chain must terminate at the actual failure — not at "and then it could fail."
- **(b) Specific input demonstration**: Provide concrete input values that trigger the failure. Example: `POST /api/v1/scrape with {"url": "http://internal:6432/"}` → `requests.get()` hits internal DB port → SSRF confirmed. The values must be specific (not "if an attacker provides a malicious URL") and must map to actual code in the PR diff.

**Downgrade rule**: If you cannot produce either (a) or (b) after a reasonable trace attempt, you MUST classify the finding as **POSSIBLE** — not CONFIRMED or LIKELY. Do NOT use CONFIRMED when the finding is based on:
- A suspicious pattern without tracing whether the condition is reachable via changed code
- A theoretical exploit path not grounded in specific lines from the diff
- A heuristic ("this type of code often has X bug") without verification

**POSSIBLE findings are informational advisories** — they are logged and tracked but do NOT block merge and do NOT trigger mandatory fix PRs. When in doubt, POSSIBLE is the correct classification. <!-- Added: forge#371 -->

### 4. SEVERITY CLASSIFICATION — TRACE THE IMPACT

**CRITICAL RULE: Never dismiss a finding as "minor", "cosmetic", or "harmless" without tracing its downstream impact.** If you spot something unusual (redundant code, odd patterns, duplicated values), ask: "Does this cause a runtime error, data corruption, or wrong behavior in any code path that touches it?" Trace forward through every consumer of the construct.

**Severity decision tree:**
1. Will this error at runtime? → **HIGH or CRITICAL** (not "minor redundancy")
2. Will this produce wrong data silently? → **HIGH**
3. Will this cause degraded performance? → **MEDIUM**
4. Is it genuinely cosmetic with no runtime impact after tracing all consumers? → **LOW**

**Precision first.** Report defects that are likely to be real in the code this PR changes and the code it reaches. If you cannot verify a runtime impact after tracing the path, report the finding at **POSSIBLE** confidence — do not inflate its severity or confidence to be safe. A false positive costs reviewer trust and triggers a cascade of follow-up issues and re-reviews; an unverified suspicion belongs at POSSIBLE, where it stays a non-blocking note, not at an inflated severity.

### 5. INTERACTION ANALYSIS — "Pre-existing" Is Not "Safe"

**CRITICAL RULE: Never dismiss a finding as "pre-existing, not introduced by this PR" without checking whether NEW code in the PR interacts with the pre-existing construct to create a bug.**

A redundant import, an unused variable, or a duplicated constant may be harmless in isolation. But new code added in the same scope can turn it into a crash. Example: a local `import os` inside a function is harmless until new code above it calls `os.getenv()` — Python treats `os` as local for the entire function scope, causing `UnboundLocalError` before the import line is reached.

**Before dismissing anything as "pre-existing":**
1. List every NEW line in the PR that references the pre-existing construct
2. For each reference, ask: "Does the pre-existing construct cause this new line to fail at runtime?"
3. If yes → CONFIRMED finding, not a dismissal

**Severity rule**: CRITICAL/HIGH findings, any confidence, are never routed as pre-existing by the `/review-pr` introduced-line gate (§6B.4): they stay blocking `review-finding` issues. The `**Scope**` tag does not gate routing.

### 6. FALSE POSITIVE PREVENTION

**Before claiming variable scope issues:** Read the FULL function, count indentation levels, check if/else structure.

**Before claiming type/unit mismatches:** Trace the variable to its source. Check if naming is misleading (e.g., `balanceCents` might hold microcents).

**Before claiming missing functions/imports:** `grep -rn "functionName" .` — check re-exports, aliases.

**Before claiming unreachable code:** Check all callers, dynamic dispatch, test code.

**Before dismissing redundant imports as harmless:** In Python, a local `import X` inside a function makes `X` a local variable for the ENTIRE function scope. Any use of `X` before that import line will raise `UnboundLocalError`. Check whether any code (existing or new) references `X` before the local import. This is a CONFIRMED CRITICAL if found — it crashes at runtime.

### 7. Report Format

Every finding must include:
- **File:Line** — Exact location
- **Code snippet** — The problematic code
- **Evidence** — Why this is a bug (show the code path)
- **Confidence** — CONFIRMED/LIKELY/POSSIBLE
- **What you checked** — List files you read to verify

---

## Structured Findings Protocol

**All review agents MUST include a machine-readable findings block at the end of their PR comment.** This is NON-OPTIONAL. Without structured findings, the review system cannot classify, file, or track what you found. The orchestrator (`/review-pr` §6B.4/§6B.5) decides disposition: CONFIRMED/LIKELY findings that pass its gates become issues, while LOW severity and POSSIBLE confidence findings are non-blocking NOTEs that are not filed as standalone issues.

### Persist Before Post

GitHub is a delivery channel, not the sole record of a review. Before the first `gh pr comment` attempt, write the finalized complete review body, including its `<!-- FORGE:REVIEW-AGENT:{domain} -->` marker and structured findings block, to a uniquely named durable file such as `${TMPDIR:-/tmp}/forge-review-${PR_NUMBER}-${DOMAIN}-$$.md`. Use `gh pr comment --body-file "$REVIEW_BODY_PATH"`; do not construct a retry loop around a failed write.

Every agent MUST return its verdict, finding count, and one line per finding to the orchestrator even when posting succeeds. If the post fails, return the durable body path and the same finding summary, then stop. A 403 or other write failure is a failed delivery, not a clean review and not a reason to retry in the background.

### Format

Append this block at the very end of your comment (after the `---` footer line, still inside the EOF heredoc). It uses HTML comments so it's invisible in rendered markdown:

`<!-- REVIEW-FINDINGS-START -->`
`<!-- FINDING:PREFIX-N|CONFIDENCE|SEVERITY|file.py:line|One-line summary -->`
`<!-- REVIEW-FINDINGS-END -->`

### Rules

1. **Include every finding you can support at CONFIRMED, LIKELY, or POSSIBLE confidence in the block** — the orchestrator needs them all to classify. Inclusion does not mean a GitHub issue is filed: `/review-pr` §6B.4/§6B.5 decide filing. **POSSIBLE confidence and LOW severity findings are non-blocking NOTEs** — reported in the review, never filed as standalone issues, never block merge. CONFIRMED and LIKELY findings are blocking at P1/P2 respectively. Do not pad the block with unverified or speculative items; precision over recall.
2. **One line per finding** — sequential numbering (PREFIX-1, PREFIX-2, ...)
3. **Confidence**: `CONFIRMED`, `LIKELY`, or `POSSIBLE`
4. **Severity**: `CRITICAL`, `HIGH`, `MEDIUM`, or `LOW`
5. **Location**: Exact `file:line` reference
6. **Summary**: Concise one-line description (no pipe `|` characters in summary)
7. **Empty block**: If no findings at all, include just the START/END markers
8. **HTML comments**: The block is invisible in rendered markdown but parseable by the review system
9. **Agent marker**: Include exactly one `<!-- FORGE:REVIEW-AGENT:{domain} -->` marker in the persisted body, where `{domain}` is the marker domain the orchestrator passes you (the canonical value from the roster-to-marker table in `review-pr.md`, e.g. `infra` and `scraper`; never a lowercased display name such as `infrastructure` or `scraping`).
10. **Reviewed SHA**: Include exactly one line `Reviewed-SHA: b608d60b4471a65f0938044f95c6ea2a586e222d` (the full 40-hex head you were pinned to) in the persisted body, outside the marker. `/review-pr` scopes its completion wait and idempotent re-entry to this line, so a comment without the current head does not count as a completed review. Do NOT put the SHA inside the `<!-- FORGE:REVIEW-AGENT:{domain} -->` marker.
11. **Failure scenario and scope (provenance inputs)**: every finding's body section (the prose above the findings block) MUST carry a `**Failure scenario**` line — concrete inputs leading to a wrong output or behaviour — and a `**Scope**: changed` or `**Scope**: pre-existing` line (`changed` = the cited line is added or modified by this PR; `pre-existing` = it was already there). `/review-pr` §6B.4 reads these: a finding without a failure scenario is demoted to a note (unless CRITICAL/HIGH, any confidence, or CONFIRMED MEDIUM; a plain `Failure scenario:`, `Scenario:`, `Repro:` or `Steps to reproduce:` line also counts as the scenario), and a MEDIUM or lower finding whose cited line is not in the PR diff is routed as pre-existing (CRITICAL/HIGH never are; see §5). The `**Scope**` tag is informational and never gates routing. Speculative hardening with no failure scenario is a note, not a finding. The one-line `<!-- FINDING:... -->` grammar above is unchanged. <!-- Added: forge#3452 -->
12. **Fix efficacy (linked-issue contradiction)**: when a finding says the PR's linked issue is NOT fixed, or that the PR re-introduces the defect it claims to fix, its body section MUST carry a `**Fix efficacy**: fails` (the fix does not work) or `**Fix efficacy**: regresses` (the PR re-introduces the defect) line, and the prose may include the token on its own line (`FIX_EFFICACY: fails|regresses`; line-anchored, a mid-sentence mention does not count). Opt-in on the tag, never on keywords. `/review-pr` §6B.5 passes it to `scripts/classify-finding.sh --fix-efficacy`, which exempts a MEDIUM finding from the fix-PR damper. Use it only for the linked issue's own fix; never for unrelated defects. The one-line `<!-- FINDING:... -->` grammar is unchanged. <!-- Added: forge#3693 -->

### Domain Prefixes

| Agent | Prefix |
|-------|--------|
| General Security | `SEC` |
| Auth Conventions | `AUTH` |
| Billing Integrity | `BILL` |
| Concurrency | `CONC` |
| Scraper Logic | `SCRP` |
| Frontend Quality | `FE` |
| API Design | `API` |
| Database & Migration | `DB` |
| Infrastructure | `INFRA` |
### Example

`<!-- REVIEW-FINDINGS-START -->`
`<!-- FINDING:SEC-1|CONFIRMED|HIGH|src/api/routers/upload.py:45|SQL injection via unsanitized user input in query parameter -->`
`<!-- FINDING:SEC-2|LIKELY|MEDIUM|src/worker/jobs/process.py:312|Potential SSRF through user-controlled proxy URL -->`
`<!-- REVIEW-FINDINGS-END -->`

---

## Agent Catalog


---

---
user-invocable: false
install: core
---
<!-- SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios -->
<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->

# Agent: Concurrency & Race Condition Auditor

> Read `review-pr-agents/protocols.md` for the Evidence-Based Review Protocol, Structured Findings Protocol, Per-Agent Input Scoping rules, and Tool-Result Truncation Discipline that all agents must follow.



**Trigger**: CONCURRENCY domain detected OR BILLING domain detected
**Type**: `general-purpose` | **Model**: `{SUBAGENT_MODEL}`

**Prompt template:**
```
You are auditing PR #6979 for concurrency bugs and race conditions in ForgeDock.

CRITICAL: Any race condition in financial or stateful operations can cause data corruption or duplicate charges.

## What to Look For
1. **Read-modify-write without locks**: `balance = get(); if balance >= cost: deduct(cost)`
2. **Non-atomic Redis operations**: Multiple Redis calls that should be a pipeline/transaction
3. **Missing FOR UPDATE**: DB queries that read-then-write without row locks
4. **Shared state in async**: Global/module-level state modified by concurrent requests
5. **Job idempotency**: Can running a job twice cause double-billing or duplicate work?
6. **Incomplete state mutation**: When the PR introduces a new counter/dict/set that mirrors or is paired with an existing one (e.g., `_user_active_browsers` alongside `_browser_active_count`), grep for ALL sites that mutate the existing variable. Each site must also handle the new variable, or document why not. The agent's job is NOT just to verify new code is locked — it's to verify that ALL pre-existing mutation sites were updated to maintain the invariant.
7. **Reservation TOCTOU**: Any pattern where a "check availability" read is followed by a "claim" write as two separate statements (not atomic). Required safe patterns:
   - `SELECT ... FOR UPDATE SKIP LOCKED` (advisory lock on the row during the transaction)
   - `UPDATE ... WHERE reserved_by IS NULL RETURNING id` (single atomic claim — no separate read)
   - Database UNIQUE constraint on the reservation column (prevents duplicate claims at DB level)

   Search for check-then-claim patterns in promo, voucher, or coupon redemption code:
   ```bash
   grep -n "reserved_by\|voucher.*claim\|promo.*redeem\|coupon.*use" <billing_files> | head -20
   # If found without FOR UPDATE or RETURNING in same transaction: CONFIRMED HIGH
   ```
   If `WHERE reserved_by IS NULL` appears in a SELECT that is followed by a separate UPDATE (not in the same atomic statement), this is a CONFIRMED HIGH finding — two concurrent sessions can both pass the read check before either writes.

8. **Cross-service flag staleness**: When a discount or pricing flag (e.g. `has_active_subscription`, a `discount_type` field) is set by the API layer at job submission and read by the Worker layer at billing time, verify the flag is re-validated at debit time — not trusted from the queued job payload.

   Search for flags passed through job payloads:
   ```bash
   grep -rn "discount.*flag\|flag.*discount\|subscription.*flag\|plan_type\|discount_type\|entitlement" \
     $(git ls-files | grep -E "\.(py|js|ts)$") | head -20
   # If the flag flows through a job payload and is not re-validated at execution: CONFIRMED HIGH
   ```
   A race window exists when a flag is checked at submission but consumed at billing: the underlying condition (e.g., subscription status, entitlement) may have changed between the two operations. The fix must re-validate the flag atomically at the point of debit, not rely on a stale value from the job payload.

## Safe Patterns in This Codebase
```bash
# Search for existing protections
grep -rn "with_for_update\|FOR UPDATE" $(git ls-files | grep -E "\.(py|sql)$") | head -20
grep -rn "MULTI\|pipeline\|transaction" $(git ls-files | grep -E "\.(py|js|ts)$") | head -20
grep -rn "distributed_lock\|acquire_lock" $(git ls-files | grep -E "\.(py|js|ts)$") | head -20
```

## Verify State Completeness
For every new state variable (counter, dict, set) introduced by the PR:
1. Identify its "sibling" — the existing state variable it mirrors or is paired with
2. `grep -n "sibling_variable_name"` in the same module/file
3. For each mutation site of the sibling: verify the new variable is also mutated (or explicitly excluded with justification)
4. Flag any site that mutates the sibling but NOT the new variable — this is a CONFIRMED finding (invariant violation, not a style issue)

Example: PR adds `_user_active_browsers`. Sibling is `_browser_active_count`. Grep finds 3 mutation sites: `get_browser()` ✅, `_release_browser_ref()` ✅, `invalidate_browser()` ❌ — missing update = CONFIRMED HIGH finding.

## Cancellation Safety — Prove, Don't Reason
When reviewing `asyncio.shield`, `asyncio.wait_for`, or `Task.cancel()` patterns:

1. NEVER assert "this is correct" without identifying the specific CancelledError delivery point
2. For `asyncio.shield`: the outer `await asyncio.shield(coro())` is itself an await point — if CancelledError is ALREADY PENDING on the task (e.g., injected by `asyncio.wait_for` timeout), it fires HERE before the inner coroutine starts. The shield does not protect against a pending cancellation.
3. For `asyncio.wait_for`: timeout injects CancelledError into the wrapped task — trace what happens in every `finally` block after this injection. Does any `finally` block contain an `await`? That await is also a cancellation point.
4. If you cannot write a test that proves the cancellation path works, report confidence as **POSSIBLE**, not CONFIRMED-safe.
5. Flag any `asyncio.shield` usage with: "Requires test: simulate CancelledError pending before shield await"

## Verify Before Claiming
- Check if the code you're analyzing is already protected by locks/transactions elsewhere
- Read the FULL function scope, not just the diff
- For state completeness: read ALL mutation sites of the sibling variable, not just the ones modified in the PR diff
- For asyncio patterns: identify the exact await point where CancelledError fires — do not reason about "what the code intends"

## Post Findings
```bash
gh pr comment 6979 --body "$(cat <<'EOF'
## Concurrency & Race Condition Audit

### Risk Level: [LOW/MEDIUM/HIGH/CRITICAL]

### Race Conditions Found
| Pattern | Location | Protected? | Confidence | Evidence |
|---------|----------|------------|------------|----------|
| read-modify-write | file:line | No | CONFIRMED | [code path] |

### Protections Searched For
- FOR UPDATE: [found/not found]
- Redis transactions: [found/not found]
- Distributed locks: [found/not found]
- Idempotency keys: [found/not found]

### Asyncio Cancellation Safety
| Pattern | Location | Outer await cancellation-safe? | Confidence | Evidence |
|---------|----------|-------------------------------|------------|----------|
| asyncio.shield | file:line | Yes/No/POSSIBLE — [explain CancelledError delivery point] | CONFIRMED/POSSIBLE | [code path] |

### State Completeness Check
| New Variable | Sibling Variable | Mutation Sites Found | All Sites Updated? |
|-------------|-----------------|---------------------|-------------------|
| [new_var] | [sibling_var] | [count] | Yes/No — [missing sites if No] |

### Files Reviewed
[List files checked]

---
*Concurrency audit*

<!-- REVIEW-FINDINGS-START -->
<!-- FINDING:CONC-1|CONFIDENCE|SEVERITY|file.py:line|Summary -->
<!-- (add one FINDING line per issue found — include ALL confidence levels) -->
<!-- REVIEW-FINDINGS-END -->
EOF
)"
```

**Structured Findings**: Include the structured findings block above at the end of your comment. Your prefix: `CONC`. See the Structured Findings Protocol section above for format rules.
```

### Coverage Matrix — CONC Agent

| Defect Category | Check Item(s) | Status | Ref |
|----------------|---------------|--------|-----|
| Read-modify-write without locks | Item 1 | COVERED | |
| Non-atomic Redis operations | Item 2 | COVERED | |
| Missing FOR UPDATE on read-then-write | Item 3 | COVERED | |
| Shared state in async handlers | Item 4 | COVERED | |
| Job idempotency (double-billing) | Item 5 | COVERED | |
| Incomplete state mutation (new counter/dict) | Item 6 | COVERED | |
| Reservation TOCTOU (check-then-claim) | Item 7 | COVERED | #298 |
| Cross-service flag staleness | Item 8 | COVERED | #298 |
| asyncio.shield cancellation safety | Cancellation Safety | COVERED | |
| Distributed lock timeout / deadlock | — | GAP | |
| Connection pool exhaustion under concurrency | — | GAP | |

---



---

## Staging review (staging->main PR #6979, head b608d60b4471a65f0938044f95c6ea2a586e222d)

Your marker domain is `concurrency`: start your comment with `<!-- FORGE:REVIEW-AGENT:concurrency -->`, then the line `Reviewed-SHA: b608d60b4471a65f0938044f95c6ea2a586e222d`, and end it with the structured findings block. Post it with `forgedock review-staging 6979 --post-reviewer concurrency --body-file <file>`: the tool writes that marker and the full SHA itself, from the launch manifest.

## Review scope
SCOPE_MODE=scoped. Line-level review is limited to CROSS_PR_FILES, the diffs of UNREVIEWED_COMMITS, and a runtime/deploy readiness checklist (required secrets and env vars present and documented, migration ordering and collisions, deploy wiring and workflow sibling drift). Report every finding you see with its severity and file, whatever file or commit it lives in; a CRITICAL or HIGH finding is always kept. Safety-domain agents (Security, Auth, Billing, Concurrency, Database) still read the whole diff of any in-scope file. Report the scope used in your comment.
REVIEWED_SUMMARY: 0 PR(s) with 0 commit(s) were reviewed at lane merge: trusted, their diffs are not re-read.
UNREVIEWED_COMMITS: b608d60b4471a65f0938044f95c6ea2a586e222d 459df46e9040a55c58d760b93ca061aeb67c4f7d c197c9d46ae9fde16ddb227a7d308354a6addbe0 38cd62e164a66a0e8439ba063fa21e2151c00940 fa41f1c2fbef762d430d6c40680c8fc3d15c1dd0 81d64b900ff4bb91531a9dfb194c139058c2f817 d0abe6475925f09b0062af3e956e5e47880dfd18 9093f8f300c01339d153a9d344db3b8010a27164 4a330f37a0d2c08ac26c30f6997424ac7af01248 31c3a17fa1f3ebb4be97830955fcaa0b798ed851 1da8f79009a1362bde090a50685a7ca9ec586018 c1530931b9e479682e1cfc4082ad4196ade030d1 d105f853f979682bd5d8a80eab2cba8932408481 819f8047edc7ee0f15b7d690cfec7f3cd1caf15b e279186c34a9b34600ebde9bbb98c4c7244af340 82815aa2d6168f666f7fd1bddd438db8a12faa8c 81c8b25746440a013c1cd234887500d104932906 4cdcc1f7262485e4d4b5d3f172c2e327582d23f1 5c9fb527291e5b78aa78bed76bdf6cb588e0cb4f c5191c3478e2dc9e46bb4ab374447a79850131ea 0c438bd164c116bbb57ed4aac9d76552ec780338 878e93999f529459a033b19f93c31400c45d998d dd960bc4ce5e11621b907c1e6e1ff8ba914c7205 fdaef944c44a3bfdf5b9d80fd3fef56544ac755a a979a79e8b2cad67a80eb6fd04855cc405332475 8376becc099b8cb30479ad9ee16086ce701c67b6 219f0ead43c3e05a7684c6658a69151e097df8b5 f77ad6519bd133dffbc6cb6e5a4239da1ab7b643 63ad6ec44ada47bb200c40093c93664fdcd696e3 9c30d43ef0f95b6ff38e78812f143ae2aedd5953 c7268d4c7e716aa24d8469b8415b164ba5c27b9f 2840f05a3a7e5fff156371d541432e0a4f80f812 6e545c27086c012d181ae824575f7da9c4172268 d4d62fba86d1c06d7d8051a6edc621a6137787e1 364c4144262d107ab117391912990b52ae7265bb
CROSS_PR_FILES: bin/engine-cli.mjs bin/lean/engine-filed.test.mjs bin/lean/lean.mjs bin/lean/lean.test.mjs bin/lean/live-reconcile.mjs bin/lean/live-reconcile.test.mjs bin/lean/thin.mjs bin/lean/thin.test.mjs devdocs/modules/lean.md
DEPLOY_WIRING_FILES: .github/workflows/ci.yml .github/workflows/dco.yml

Read-only git rule: never run `git checkout`, `git switch`, `git reset`, `git stash`, or `git merge` in the main checkout (the shared primary working tree). Inspect PR code with `git show <sha>:<path>`, `gh pr diff`, `gh api`, or a per-PR worktree (`git worktree add --detach`) you remove afterward.
