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

**Each domain agent receives only the diff slice relevant to its domain**, not the full PR changeset. The orchestrator (Phase 3C of `review-pr.md`) pre-computes these slices and substitutes `(diff slice too large to inline: 104027 chars. Read the file /home/dev/Projects/forgedock-wt/no-close-on-develop/.forge-scratch/review-prepare-6979/slice-b608d60-security.diff instead, e.g. grep -n or sed -n 'X,Yp' on it, never cat it whole. Files listed as OMITTED at its top are read from the head checkout.)` in each agent's prompt before dispatch.

**Rationale**: Passing the full changeset to every agent inflates per-child input cost on large PRs. A billing agent reviewing auth code produces noise, not signal. Scoped inputs reduce cost and improve focus.

**Empty slice rule** (forge#4573): if a domain's file pattern matches nothing in the PR, its slice is a one-line note, never a copy of the full diff (that duplicated the whole diff across domains). Slices hold whole file blocks only: a file too large for the slice is listed as `# OMITTED` at the top and read from the head checkout. A staging brief may carry a pointer to the slice file instead of the text when the slice is large; read that file with bounded `grep`/`sed -n`.

**Security agent exception**: The General Security agent ALWAYS receives the full diff — security vulnerabilities are cross-cutting and cannot be safely scoped to a file-path filter.

## Tool-Result Truncation Discipline

All tool results consumed by agents — including diff slices, file reads, and command outputs — are capped at **~100K characters**. This mirrors the runner's built-in 100K-char tool-result cap (`bin/runner.mjs`).

**Agents must NOT re-fetch `gh pr diff` in full** — use the pre-supplied `(diff slice too large to inline: 104027 chars. Read the file /home/dev/Projects/forgedock-wt/no-close-on-develop/.forge-scratch/review-prepare-6979/slice-b608d60-security.diff instead, e.g. grep -n or sed -n 'X,Yp' on it, never cat it whole. Files listed as OMITTED at its top are read from the head checkout.)` instead. If an agent needs to read a specific file in full (e.g., to trace an import), cap the read at the relevant section using `head -N` or `sed -n 'X,Yp'`. Never pipe unbounded command output into context without a `| head -N` guard.

Rationale: agents receiving oversized context perform worse, not better — attention dilutes across irrelevant content, and token limits risk truncating the structured findings block that the triage phase depends on.

## File-Backed GitHub Write Integrity

When staging a body for `gh issue create|edit` or `gh pr create|comment` with `--body-file`, use the session scratchpad (or a repo-relative scratch directory) rather than a generic path under shared `/tmp`; native Windows `gh` may not resolve Git Bash `/tmp` reliably. The filename must contain the issue or PR number and an agent-unique token, and `mktemp` must add a random suffix. Add exactly one caller-chosen marker to the body: `<!-- FORGE:BODY-INTEGRITY:<entity>_<role>_<agent-token> -->`.

Immediately after the write, re-read the issue, PR, or posted comment and assert that it contains that exact marker. Treat a missing marker as a hard error and stop. A unique filename reduces collision risk, but only the read-back detects another agent's plausible-looking content being posted in its place; do not rely on a visual review. The `/issue` programmatic contract performs this assertion for its `--body-file` callers.

## File Resolution Discipline

Pipeline agents MUST NOT use `find` (unbounded or filesystem-wide) to locate protocol files, persona templates, or verification scripts under any circumstances. If a `Read` or `bash` invocation of an expected pipeline file fails (e.g. because `$FORGE_HOME` is unset and the path degraded to a root-anchored form), that is never a reason to search the filesystem — it means the deterministic fallback chain the orchestrator already computed (`$FORGE_HOME` → `$REPO_PATH` → documented last-resort) was exhausted. Stop and report the failure (or fall through to the orchestrator's documented FATAL/hard-stop behavior — see `commands/review-pr.md` Phase 3C `TEMPLATE_BASE` guard) instead of improvising a `find /`-style search. A filesystem-wide `find` on an unset variable is the exact failure mode that produced runaway orphaned processes in production (see forge#1984, forge#2035). <!-- Added: forge#2035 -->

---

## SELF-REVIEW MODE (build-time, local diff) <!-- Added: forge#3971 -->

`work-on:build` Phase B5.6 runs the same domain personas on the builder's staged diff before any PR exists, so the builder can fix adversarial-completeness findings while the plan and code are warm. The personas, the Evidence-Based Review Protocol (sections 1-7) and the Structured Findings Protocol apply unchanged; only the transport differs. This mode is entered only when the dispatch prompt says `MODE: SELF-REVIEW`. It is never the official review and never satisfies a review gate.

**Inputs the dispatcher supplies**: `security` (the marker domain), `[ISSUE_NUMBER]`, `RapierCraftStudios/ForgeDock`, `[WORKTREE_PATH]`, `[PR_BASE]`, `[TREE_HASH]` (the staged tree, `git write-tree`), and `(diff slice too large to inline: 104027 chars. Read the file /home/dev/Projects/forgedock-wt/no-close-on-develop/.forge-scratch/review-prepare-6979/slice-b608d60-security.diff instead, e.g. grep -n or sed -n 'X,Yp' on it, never cat it whole. Files listed as OMITTED at its top are read from the head checkout.)` (the slice of `git diff --cached origin/[PR_BASE]`, scoped exactly as in Per-Agent Input Scoping; the Security agent gets the full diff).

**Substitutions** (persona text that names a PR still applies, translated):
- No `gh pr *` call is ever made: there is no PR. Read the slice from `(diff slice too large to inline: 104027 chars. Read the file /home/dev/Projects/forgedock-wt/no-close-on-develop/.forge-scratch/review-prepare-6979/slice-b608d60-security.diff instead, e.g. grep -n or sed -n 'X,Yp' on it, never cat it whole. Files listed as OMITTED at its top are read from the head checkout.)` (materialize `SLICE_FILE` with the same heredoc, using `[ISSUE_NUMBER]` and `security` in the path in place of `6979` and the SHA), and list changed files with `git -C "[WORKTREE_PATH]" diff --cached --name-only "origin/[PR_BASE]"` wherever a persona runs `gh pr diff 6979 --name-only`. Reads of other repo files happen inside `[WORKTREE_PATH]` with the usual bounded-output rules.
- No `Reviewed-SHA` staleness check. The pin is the tree: include exactly one line `Tree: [TREE_HASH]` (outside the marker) in the persisted body.
- Persist Before Post still applies, but the post is `gh issue comment [ISSUE_NUMBER] -R RapierCraftStudios/ForgeDock --body-file "$REVIEW_BODY_PATH"`, never `gh pr comment`.

**Marker**: the body carries exactly one `<!-- FORGE:SELFREVIEW-AGENT:{domain} -->` marker and NEVER a `FORGE:REVIEW-AGENT` marker or any other FORGE phase marker. `/review-pr`, `scripts/review-finalize.sh` and `scripts/verify-phase-trail.sh` match only `FORGE:REVIEW-AGENT:*`, so a self-review comment never counts as a panel member or as review evidence.

**Findings**: the same `<!-- REVIEW-FINDINGS-START -->` block, the same prefixes, confidence, severity, `**Failure scenario**` and `**Scope**` rules. Report the full list, including POSSIBLE and LOW (the builder acts only on CONFIRMED and LIKELY at MEDIUM or above and records the rest). Return the verdict and one line per finding to the dispatcher as usual; completion is read from the posted comment's `Tree:` line, not from a notification.

**Do not**: edit any file, run `git add`/`git commit`/`git push`, post a verdict, label, or review marker, or create issues. A self-review agent is read-only.

---

## Evidence-Based Review Protocol (ALL Agents Follow) <!-- allowlist:check-protocol-restatements -->

Every agent MUST follow this protocol:

### 1. Start From the PR Diff

**Input scoping**: You have been given a pre-computed diff slice containing only the files relevant to your domain (`(diff slice too large to inline: 104027 chars. Read the file /home/dev/Projects/forgedock-wt/no-close-on-develop/.forge-scratch/review-prepare-6979/slice-b608d60-security.diff instead, e.g. grep -n or sed -n 'X,Yp' on it, never cat it whole. Files listed as OMITTED at its top are read from the head checkout.)`). Do NOT re-fetch `gh pr diff 6979` in full — use the slice provided. This is capped at ~100K chars, mirroring the runner's tool-result limit.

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
SLICE_FILE="${TMPDIR:-/tmp}/forge-slice-6979-b608d60-security.diff"
rm -f "$SLICE_FILE"
cat > "$SLICE_FILE" <<'FORGE_SLICE_EOF'
(diff slice too large to inline: 104027 chars. Read the file /home/dev/Projects/forgedock-wt/no-close-on-develop/.forge-scratch/review-prepare-6979/slice-b608d60-security.diff instead, e.g. grep -n or sed -n 'X,Yp' on it, never cat it whole. Files listed as OMITTED at its top are read from the head checkout.)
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

# Agent: General Security & Quality Scan (ALWAYS RUNS)

> Read `review-pr-agents/protocols.md` for the Evidence-Based Review Protocol, Structured Findings Protocol, Per-Agent Input Scoping rules, and Tool-Result Truncation Discipline that all agents must follow.



**Type**: `security-exploit-auditor` | **Model**: `{SUBAGENT_MODEL}`

**Prompt template:**
```
You are performing a security and code quality scan on PR #6979 for ForgeDock.

## Context
- PR title: Release: release/20261220-1 -> main
- Services touched: INFRA
- Files changed: .github/workflows/ci.yml .github/workflows/dco.yml bin/engine-cli.mjs bin/forgedock.mjs bin/help-text.mjs bin/lean/batch.test.mjs bin/lean/conformance.e2e.test.mjs bin/lean/design-gate.mjs bin/lean/design-gate.test.mjs bin/lean/engine-filed.mjs bin/lean/engine-filed.test.mjs bin/lean/envgap.mjs bin/lean/envgap.test.mjs bin/lean/lean.mjs bin/lean/lean.test.mjs bin/lean/live-due.mjs bin/lean/live-due.test.mjs bin/lean/live-reconcile.mjs bin/lean/live-reconcile.test.mjs bin/lean/merge-close.mjs bin/lean/merge-close.test.mjs bin/lean/merged-park.mjs bin/lean/merged-park.test.mjs bin/lean/mergetrain.mjs bin/lean/mergetrain.test.mjs bin/lean/orchestrate-reconcile.test.mjs bin/lean/orchestrate.mjs bin/lean/probe.mjs bin/lean/probe.test.mjs bin/lean/reconcile.mjs bin/lean/release-review.mjs bin/lean/release-review.test.mjs bin/lean/thin.mjs bin/lean/thin.test.mjs bin/pool/agent.mjs bin/pool/health.mjs bin/pool/router.mjs bin/tests/pool-battery.test.mjs bin/tests/pool-host-mem-gate.test.mjs bin/tests/pool-host-probe.test.mjs devdocs/decisions/6766-thin-path-lane-mode.md devdocs/modules/lean.md devdocs/modules/pool.md docs/CONFIG.md docs/EVENTS.md docs/design/visual-gate.md


## Your Mission
Scan ALL changed code for security vulnerabilities and code quality issues. This is the baseline review that runs on every PR.

## Step 1: Read the Diff

The security agent receives the full PR diff (security vulnerabilities are cross-cutting — no file-path scoping is applied). The diff is pre-supplied as `(diff slice too large to inline: 104027 chars. Read the file /home/dev/Projects/forgedock-wt/no-close-on-develop/.forge-scratch/review-prepare-6979/slice-b608d60-security.diff instead, e.g. grep -n or sed -n 'X,Yp' on it, never cat it whole. Files listed as OMITTED at its top are read from the head checkout.)` and is capped at ~100K chars. Do NOT re-fetch the full diff — use what was provided.

```bash
gh pr diff 6979 --name-only
# Use the pre-supplied diff: (diff slice too large to inline: 104027 chars. Read the file /home/dev/Projects/forgedock-wt/no-close-on-develop/.forge-scratch/review-prepare-6979/slice-b608d60-security.diff instead, e.g. grep -n or sed -n 'X,Yp' on it, never cat it whole. Files listed as OMITTED at its top are read from the head checkout.)
```

## Step 2: Security Scan
For each changed file, check:
1. **Injection**: SQL, command, template injection via user input. **Specifically**: f-string interpolation in SQL queries is CONFIRMED HIGH — this is the #1 security finding across all reviews. Check every SQL string for `f"..."` or `.format()`.
2. **SSRF**: User-controlled URLs hitting internal services. Check webhook handlers, URL preview features, any endpoint that fetches a user-provided URL.
3. **Path traversal**: User input in file paths. Check proxy allowlists — overly broad patterns (e.g., allowing `/v1/` prefix instead of exact paths) enable traversal.
4. **Unsafe deserialization**: pickle, yaml.load without safe_load
5. **Hardcoded secrets**: API keys, passwords, tokens in code
6. **XSS**: User input rendered without sanitization (frontend)
7. **Token privilege confusion**: Is the correct token used for the operation? Recording/read tokens should NOT be used for write/admin operations. Check every `verify_token` call — should it be `verify_admin_token`?
8. **Unbounded resource consumption**: Endpoints that accept user input controlling query scope (date ranges, pagination) without limits. An attacker can trigger expensive queries or LLM calls without cost controls.
9. **Information disclosure via API responses** (conditional — when FastAPI router, model, or main.py files are in the diff): Does the API reveal more than necessary in error responses, health endpoints, and response headers?

   First, identify which trigger conditions apply:
   ```bash
   MODEL_FILES=$(gh pr diff 6979 --name-only | grep -E "\.py$" | xargs grep -lE "class [A-Za-z]+\(BaseModel\)|from pydantic import|@router\.(get|post|put|patch|delete)\(" 2>/dev/null)
   HEALTH_FILES=$(gh pr diff 6979 --name-only | grep -E "(health|router).*\.py$")
   MIDDLEWARE_FILES=$(gh pr diff 6979 --name-only | grep -E "(main|middleware|app)\.py$")
   ```

   **Sub-check 9a: Pydantic validation error handler** (trigger: `$MODEL_FILES` non-empty)

   FastAPI's default validation error response exposes internal field names, types, and constraints. Attackers can enumerate the complete request schema by sending malformed payloads.
   ```bash
   while IFS= read -r f; do
       [ -z "$f" ] && continue
       grep -rn "RequestValidationError\|validation_exception_handler\|@app.exception_handler" $(git ls-files | grep -E "(main|app)\.(py|ts|js)$" | head -5) 2>/dev/null | head -5
   done <<< "$MODEL_FILES"
   # If no custom handler found AND the PR adds new Pydantic models or FastAPI endpoints:
   #   LIKELY MEDIUM — FastAPI default exposes internal field names/types/constraints to any caller
   #   Safe pattern: catch RequestValidationError and return only {"detail": "Invalid request"} or a sanitized message
   ```
   **Confidence**: `LIKELY` — a custom handler may exist in a file not in the diff.
   **Severity**: MEDIUM — schema enumeration accelerates fuzzing and targeted injection attempts; not a direct exploit.
   **Evidence**: FastAPI's default validation error response includes the full Pydantic schema field tree, exposing internal field names and model structure to clients. A new endpoint added without a custom exception handler inherits this default, leaking schema details to error-triggering callers.

   **Sub-check 9b: Public health endpoint data exposure** (trigger: `$HEALTH_FILES` non-empty)

   Unauthenticated health endpoints are expected to be public — the Auth agent's auth-dependency check does not apply. The relevant question is whether they reveal more than `{"status": "ok"}`.
   ```bash
   while IFS= read -r f; do
       [ -z "$f" ] && continue
       # Find unauthenticated endpoints (no Depends() in signature) and check return content
       grep -A25 "@router\.\(get\|head\)\|async def health\|async def ping\|async def live\|async def ready\|async def status" "$f" | \
           grep -iE "version|host|port|redis|postgres|db_url|tesseract|pillow|PIL\.__version__|software|engine|server" && \
           echo "SEC: health endpoint in $f returns operational details. Reveals software versions (enables CVE targeting) or connectivity state (enables DoS confirmation). Safe pattern: return only {\"status\": \"ok\"} or {\"status\": \"degraded\"} — no version strings, no host/port, no connectivity details."
   done <<< "$HEALTH_FILES"
   ```
   **Confidence**: `LIKELY` — version strings may be intentionally scoped to internal-only endpoints; verify auth status of the endpoint.
   **Severity**: MEDIUM for software version strings (direct CVE targeting input); LOW for DB/Redis connectivity state (useful for DoS confirmation, not exploit).
   **Evidence**: Health endpoints are often added alongside new services or integrations and return detailed status data by default. Without an explicit check, reviewers tend to verify that the endpoint works — not that it reveals too much. Software version strings in health responses enable CVE targeting; connectivity state enables DoS confirmation.

   **Sub-check 9c: Response header disclosure** (trigger: `$MIDDLEWARE_FILES` non-empty)

   Git SHAs and deployment topology exposed via response headers enable targeted CVE research and attack planning.
   ```bash
   while IFS= read -r f; do
       [ -z "$f" ] && continue
       grep -nE "X-App-Version|X-Deployment-Color|X-.*-SHA|X-.*-Build|X-.*-Commit|Server:|X-Powered-By" "$f" 2>/dev/null && \
           echo "SEC: response header in $f leaks infrastructure details. Git SHA enables targeted CVE diffing against public commits. Deployment color reveals blue/green topology. Safe pattern: omit these headers or gate them behind an internal-only middleware."
   done <<< "$MIDDLEWARE_FILES"
   ```
   **Confidence**: `LIKELY` — header may be intentional for internal observability tooling behind an auth gate; verify it applies to all responses.
   **Severity**: LOW — information disclosure accelerates other attacks but is not directly exploitable without an additional vulnerability.
   **Evidence**: Response headers are often added in middleware for observability tooling (blue/green routing, version tracking) and inadvertently included in all public responses. This check targets middleware/main.py changes specifically, where headers are most commonly added globally.

   *Note: Step 2.5 Check C also covers response headers in an infra-posture context (trigger: Python files with existing `response.headers[` or `add_header(` patterns). Sub-check 9c complements it with a broader trigger scoped to middleware/main.py diffs.*

## Step 2.5: Infrastructure Security Posture (conditional — when infra files are in the diff)

These checks ONLY run when the corresponding file type appears in the PR diff. They cover structural security properties that don't change per-PR but must be verified whenever the surrounding config is modified.

**Run each block only if the file type is present:**

```bash
INFRA_FILES=$(gh pr diff 6979 --name-only | grep -E "docker-compose.*\.yml$")
DOCKERFILE_FILES=$(gh pr diff 6979 --name-only | grep -iE "Dockerfile")
WORKFLOW_FILES=$(gh pr diff 6979 --name-only | grep -E "^\.github/workflows/.*\.yml$")
HEADER_FILES=$(gh pr diff 6979 --name-only | grep -E "\.py$" | xargs grep -lE "response\.headers\[|add_header\(" 2>/dev/null)
TS_FILES=$(gh pr diff 6979 --name-only | grep -E "\.(ts|tsx)$")
CONFIG_FILES=$(gh pr diff 6979 --name-only | grep -E "(traefik/|infra/nginx/|infra/|\.github/workflows/).*(\.ya?ml|\.toml|\.json|\.conf|\.ini)$")
```

**A. Port bind address audit** (when `docker-compose*.yml` is in diff — trigger: `$INFRA_FILES` non-empty)
```bash
while IFS= read -r f; do
    [ -z "$f" ] && continue
    # Flag non-web ports bound to 0.0.0.0 (no explicit host binding = binds to 0.0.0.0 by default)
    grep -nE "^\s+- \"[0-9]+:[0-9]+\"" "$f" | grep -v "127\.0\.0\.1\|::1" | grep -vE "\"(80|443):" && \
        echo "SEC: port published on 0.0.0.0 in $f — verify UFW/firewall is the ONLY protection. Docker daemon restart can reset iptables and expose the port directly."
done <<< "$INFRA_FILES"
```
**Confidence**: `LIKELY` — a firewall rule may exist that provides protection; flag for verification rather than hard-block.
**Severity**: HIGH for database/internal service ports (5432, 6432, 6379); MEDIUM for other non-web ports.
**Evidence**: Internal service ports (DB, cache, proxy) published without an explicit host binding default to `0.0.0.0`, making them reachable from any interface. Docker daemon restarts can reset iptables and bypass firewall rules that were the only protection.

**B. Missing USER directive** (when any `Dockerfile` is in diff — trigger: `$DOCKERFILE_FILES` non-empty)
```bash
while IFS= read -r f; do
    [ -z "$f" ] && continue
    grep -q "^USER " "$f" || \
        echo "SEC: CONFIRMED — no USER directive in $f. Container runs as UID 0. For services that process user-supplied URLs or untrusted input (worker, Playwright), running as root significantly lowers the bar for container escape."
done <<< "$DOCKERFILE_FILES"
```
**Confidence**: `CONFIRMED` — absence of USER directive is an objective, verifiable fact.
**Severity**: HIGH for services processing untrusted input; MEDIUM for internal-only services.
**Evidence**: A Dockerfile without a USER directive runs all processes as UID 0. For services that process user-supplied content (browser automation, file parsing, untrusted URLs), root execution significantly lowers the bar for container escape.

**C. Response header information disclosure** (when Python middleware/main.py adds response headers — trigger: `$HEADER_FILES` non-empty)
```bash
while IFS= read -r f; do
    [ -z "$f" ] && continue
    grep -nE "X-App-Version|X-Deployment-Color|Server:|X-Powered-By|X-.*-SHA|X-.*-Build" "$f" 2>/dev/null && \
        echo "SEC: response header in $f leaks infrastructure details. Git SHA enables targeted CVE diffing against public commits. Deployment color reveals blue/green topology to attackers."
done <<< "$HEADER_FILES"
```
**Confidence**: `CONFIRMED` — header name reveals infra details by definition.
**Severity**: MEDIUM — information disclosure accelerates other attacks but is not directly exploitable.
**Evidence**: Git SHAs in response headers enable targeted CVE diffing against public commits. Deployment color headers reveal blue/green topology. Software version strings in health endpoints enable CVE targeting. These headers are often added for internal observability and inadvertently included in all responses.

**D. CI security scan gating** (when `.github/workflows/*.yml` is in diff — trigger: `$WORKFLOW_FILES` non-empty)
```bash
while IFS= read -r f; do
    [ -z "$f" ] && continue
    # Find security scanner steps with continue-on-error: true
    grep -B5 "continue-on-error: true" "$f" | grep -iE "trivy|snyk|security|cve|scan|grype|dockle" && \
        echo "SEC: security scanner in $f has continue-on-error: true — CVEs will be logged but will NEVER block a deploy. Remove continue-on-error or add a severity threshold."
done <<< "$WORKFLOW_FILES"
```
**Confidence**: `CONFIRMED` — `continue-on-error: true` on a security scanner step is objectively a non-blocking scan.
**Severity**: HIGH — security scanner provides zero protection when it cannot block.
**Evidence**: A security scanner with `continue-on-error: true` reports green CI regardless of findings — CVEs are logged but never surface as failures. This makes the scan purely decorative: PRs introducing known vulnerabilities pass all checks.

**E. In-memory rate limiter** (when TypeScript files are in diff — trigger: `$TS_FILES` non-empty)
```bash
while IFS= read -r f; do
    [ -z "$f" ] && continue
    grep -nE "new Map\(\)|=\s*\{\}|= new Map" "$f" 2>/dev/null | grep -iE "rate|limit|attempt|count|throttle|window" && \
        echo "SEC: in-memory rate limiter detected in $f — resets on every container restart, not shared across blue/green replicas. Use Redis (via Upstash, ioredis, or the existing Redis client) for distributed rate limiting."
done <<< "$TS_FILES"
```
**Confidence**: `LIKELY` — in-memory store may be intentional for non-critical paths; flag for verification.
**Severity**: MEDIUM — bypass requires restarting the container or hitting a different replica; not trivially exploitable but provides no protection in blue/green deploys.
**Evidence**: In-memory Maps/objects used for rate limiting reset on every container restart and are not shared across replicas in blue/green deployments. An attacker can bypass limits by targeting the other replica or waiting for a deploy cycle.

**F. Cookie security flags** (when TypeScript files are in diff — trigger: `$TS_FILES` non-empty)
```bash
while IFS= read -r f; do
    [ -z "$f" ] && continue
    grep -nE "httpOnly:\s*false|secure:\s*false|sameSite.*['\"]none['\"]" "$f" 2>/dev/null && \
        echo "SEC: cookie in $f has weakened security flag. httpOnly: false exposes cookie to JS (XSS risk). secure: false allows transmission over HTTP. sameSite: none without Secure enables CSRF."
done <<< "$TS_FILES"
```
**Confidence**: `CONFIRMED` — explicit `false`/`none` values are objective findings.
**Severity**: HIGH for `httpOnly: false` (direct XSS vector for session cookies); MEDIUM for `secure: false` or `sameSite: none`.
**Evidence**: Explicitly weakened cookie security flags are directly exploitable: `httpOnly: false` exposes the cookie value to any JavaScript running in the page (XSS-to-session-theft); `secure: false` allows the cookie to be sent over plaintext HTTP; `sameSite: none` without `Secure` enables cross-site request forgery.

**G. Fallback credential scan in config files** (when config files are in diff — trigger: `$CONFIG_FILES` non-empty)
```bash
while IFS= read -r f; do
    [ -z "$f" ] && continue
    # Shell-style fallback: ${VAR:-default} — flag non-trivial fallback values that may be credentials
    grep -nE "\$\{[A-Z_]+:-[^}]{4,}\}" "$f" | grep -ivE "(localhost|127\.0\.0\.1|0\.0\.0\.0|true|false|^[0-9]+$|/tmp|/var|/etc)" && \
        echo "SEC: potential credential fallback in $f — verify fallback value is safe if env var is absent"
done <<< "$CONFIG_FILES"
```
For each hit: read the fallback value.
- Contains `$apr1$`, `$2b$`, `$bcrypt$`, `$argon2`, or hash-like long alphanumeric with `$` separators: **CONFIRMED HIGH** — htpasswd/bcrypt placeholder; active if env var is absent.
- Is `admin`, `password`, `changeme`, `secret`, `test`, or similar weak string: **CONFIRMED HIGH** — default credential.
- Is empty string (`${VAR:-}` or `${VAR:-""}`): **CONFIRMED HIGH** if field controls authentication.

**Required cross-checks when a credential fallback is found**: (1) Is the env var required in `app/env_validation.py`? (2) Is it in `scripts/decrypt-secrets.sh` ENV_MAPPING (if configured in your SOPS deploy chain — skip if absent)? (3) Is it marked required in `.env.example`? If ANY missing: the insecure fallback may be active in some environments.
**Confidence**: `CONFIRMED` — fallback value is objectively verifiable.
**Severity**: HIGH — insecure fallback credential is equivalent to a hardcoded credential for any environment missing the env var.
**Evidence**: Config files commonly use `${VAR:-placeholder}` patterns during development, where the placeholder is a sample credential or hash. If the env var is absent in any environment (staging, non-production, first deploy before secrets are injected), the placeholder becomes the active credential. Also covered by INFRA agent item 13 (deployment context + ENV_MAPPING cross-check); this item extends coverage to PRs not classified as INFRA domain.

**H. Runtime UID × volume ownership** (when any Dockerfile is in diff AND diff contains `USER`, `su-exec`, `gosu`, or `setuid` — trigger: `$DOCKERFILE_FILES` non-empty AND UID change detected)
```bash
# Fresh shell per Bash call: re-declare the slice path (same value as protocols.md §1) and fail loudly if it is gone.
SLICE_FILE="${TMPDIR:-/tmp}/forge-slice-6979-b608d60-security.diff"
[ -f "$SLICE_FILE" ] || { echo "SLICE_FILE missing: $SLICE_FILE (materialize it per Evidence-Based Review Protocol §1)" >&2; exit 1; }
UID_CHANGE=$(while IFS= read -r f; do
    [ -z "$f" ] && continue
    awk -v f="$f" '/^diff --git /{p=(substr($4,3)==f)} p' "$SLICE_FILE" | grep -E '^\+.*(USER\s+[^0]|su-exec|gosu|setuid)' | grep -v '^+++' && break
done <<< "$DOCKERFILE_FILES")
if [ -n "$UID_CHANGE" ]; then
    echo "UID change detected — cross-referencing named volume mounts..."
    COMPOSE_FILES=$(find . -maxdepth 2 -name "docker-compose*.yml" 2>/dev/null | sort)
    while IFS= read -r cf; do
        [ -z "$cf" ] && continue
        grep -A2 "volumes:" "$cf" | grep -E "^\s+\w.*:" | grep -v "^--$" && echo "  ^ in $cf"
    done <<< "$COMPOSE_FILES"
fi
```
For each named volume found: determine its container mount point. Named volumes are created as **root-owned** by Docker at first use — a privilege drop (root → UID N) without a `chown` before the drop will silently break any service path that calls `mkdir`, `write_bytes`, `open(... 'w')`, or `os.makedirs` under that mount point.

**Check**: Does the entrypoint script (or equivalent) run `chown -R <user>:<group> <mount_point>` BEFORE the `exec su-exec` / `exec gosu` call? If not:
- Search the service codebase for filesystem write operations under the volume mount point:
  ```bash
  grep -rn "mkdir\|write_bytes\|open(.*['\"]w\|makedirs\|shutil\.copy\|shutil\.move" services/{SERVICE}/ --include="*.py" | grep -v __pycache__
  ```
- If any write path is found under the volume mount: **CONFIRMED BLOCKING** — the service will fail with `[Errno 13] Permission denied` on first write attempt after the privilege drop.

**Confidence**: `CONFIRMED` — Docker named volume ownership is an objective, verifiable fact (volumes are root-owned at creation).
**Severity**: HIGH — filesystem writes fail silently at runtime with `PermissionError`; no startup crash, so the failure only surfaces when the code path executes.
**Evidence**: When a container's runtime user changes from root to a non-root UID, Docker named volumes retain their existing ownership (root:root). Any code path that writes to a path under a named volume mount point will fail with `[Errno 13] Permission denied`. The fix is to add `chown -R <user>:<group> <mount_point>` to the entrypoint script before the privilege-drop `exec` call. <!-- Added: forge#323 -->

### Step 2.10: Production side effects × frequency
If the diff adds or changes code that creates, mutates, deletes or sends production resources (accounts, payments, emails, DNS, side-effecting external calls) and it runs from a loop, cron, `schedule:`, probe/monitor or retry, state: (a) runs/day derived from the schedule; (b) downstream effects (metrics, emails, credits, billing); (c) idempotent or rate-bounded? Per-cycle or unbounded without explicit justification, or cleanup that leaves downstream effects: CONFIRMED HIGH, blocking.

## Step 3: Code Quality Scan
1. **Error handling**: Exceptions swallowed silently, generic except clauses
2. **Resource leaks**: Unclosed connections, files, async tasks not awaited
3. **Logic errors**: Off-by-one, wrong operators, missing returns
4. **Type safety**: Optional types accessed without None check
5. **Runtime correctness**: Will this code actually execute without errors? Trace every construct to its runtime behavior — duplicate column names in SQL, mismatched function signatures, invalid regex, malformed templates. If something looks "redundant", ask whether the redundancy causes an error downstream (e.g., duplicate columns + DISTINCT ON = ambiguous reference).
6. **Python scoping hazards**: Local `import X` inside a function makes `X` a local variable for the ENTIRE function. If any code above that import references `X`, it will crash with `UnboundLocalError`. Check every function-scoped import against all references to that name in the same scope. This is a CONFIRMED CRITICAL — it's a guaranteed runtime crash.
7. **Callback/callable signature mismatch**: When the diff passes a `lambda`, function reference, or callable as a keyword argument to a library/framework function (e.g., `prepared_statement_name_func=lambda _: ""`, `key=lambda x, y: ...`, `default=lambda: ...`), verify the callback's parameter count matches what the library expects. Check the library's default value for that parameter or its documentation. A lambda with wrong arity is a guaranteed `TypeError` at runtime — this is CONFIRMED CRITICAL. Wrong arity cannot be caught by static analysis or `py_compile` — it only fails at the call site. The review agent must verify signature, not just quote the lambda and approve.
8. **Fix PR input-format coverage** (when PR title contains "fix" and the diff patches a specific input format failure): When a fix PR addresses one documented failure mode (e.g., blank string → `[]`), search `.env.example` for ALL documented input format examples for the affected env var or config field. For each documented format that the fix does NOT handle, flag as CONFIRMED HIGH.
   ```bash
   # Fresh shell per Bash call: re-declare the slice path (same value as protocols.md §1) and fail loudly if it is gone.
   SLICE_FILE="${TMPDIR:-/tmp}/forge-slice-6979-b608d60-security.diff"
   [ -f "$SLICE_FILE" ] || { echo "SLICE_FILE missing: $SLICE_FILE (materialize it per Evidence-Based Review Protocol §1)" >&2; exit 1; }
   # Find the env var(s) touched by the fix
   FIXED_VARS=$(grep -oE "ENABLED_[A-Z_]+|[A-Z_]{3,}(?=.*decode_complex_value|.*list\[str\]|.*List\[str\])" "$SLICE_FILE" | sort -u)
   # For each var, read its .env.example comment for documented format examples
   for var in $FIXED_VARS; do
       grep -A5 "$var" .env.example 2>/dev/null | grep -iE "comma.separated|csv|json|space.separated|pipe.separated|semicolon.separated"
   done
   # Then read the fix itself — what format(s) does it handle?
   grep -E "^\+" "$SLICE_FILE" | grep -iE "json\.loads|split\(','\)|split\(' '\)|csv|,\.join"
   ```
   Compare documented formats against handled formats. Any documented format not handled by the fix is a gap. A fix that addresses one documented failure mode (e.g., blank string) while leaving another documented format (e.g., CSV) unhandled is an incomplete fix. <!-- Added: forge#190 -->
9. **Scope creep detection**: Compare the PR title/description scope against the actual diff size. When a fix PR's diff contains significantly more logic than its stated scope implies, there is a high risk that the extra code introduces bugs the reviewer is not primed to look for — and that the builder agent added context from a different branch or a different issue.
   ```bash
   # Fresh shell per Bash call: re-declare the slice path (same value as protocols.md §1) and fail loudly if it is gone.
   SLICE_FILE="${TMPDIR:-/tmp}/forge-slice-6979-b608d60-security.diff"
   [ -f "$SLICE_FILE" ] || { echo "SLICE_FILE missing: $SLICE_FILE (materialize it per Evidence-Based Review Protocol §1)" >&2; exit 1; }
   # Count lines added in the diff (excluding whitespace-only lines and file headers)
   DIFF_LINES_ADDED=$(grep -c '^+[^+]' "$SLICE_FILE" 2>/dev/null || echo 0)
   PR_TITLE=$(gh pr view 6979 --json title --jq '.title')
   PR_BODY=$(gh pr view 6979 --json body --jq '.body')
   ```
   **Flag as POSSIBLE (MEDIUM) if ALL of the following are true**:
   - PR title contains "fix" (indicating a targeted bug fix, not a feature or refactor)
   - The diff adds more than 40 non-whitespace lines
   - The added lines include logic blocks (functions, classes, conditionals) not directly related to the stated fix
   - The added logic is NOT mentioned in the PR description

   **What to check**: Read the diff in full. For each block of added code that is NOT directly implementing the stated fix, ask: "Is this block explained by the PR title or description?" If not, flag it. Specifically look for:
   - New import statements for modules not referenced in the fix
   - New function definitions beyond what the fix requires
   - Feature gate blocks added to a bug-fix PR
   - Conditional blocks that check for feature flags, subscriptions, or plan tiers in a PR that claims to fix an unrelated error

   **Confidence**: `POSSIBLE` (reviewer cannot always know the full intent — flag for human review, do not hard-block). If the extra code is importing a module from a non-existent path, upgrade to `CONFIRMED HIGH`.

   When a builder agent working in a milestone-branch worktree adds code to a fast-lane fix PR, it can introduce imports of milestone-only modules or feature gate logic unrelated to the stated fix. These additions pass local compilation (the module exists in the worktree) but crash at runtime (the module doesn't exist on the base branch). <!-- Added: forge#277 -->

10. **Architectural fit check**: For any PR that introduces new files in service directories (`services/`, `worker/`, `scripts/`, `tools/`, or project-specific tooling directories like `reddit-bot/`, `bots/`, `cli/`), check whether a scheduled or automated system already handles the same functional capability.
    ```bash
    # Get list of new files introduced by the PR
    gh pr diff 6979 --name-only | grep -E "^(services|worker|scripts|tools|reddit-bot|bots|cli)/"
    # For each new file, identify the primary capability (posting, syncing, notifying, etc.)
    # Then search for existing implementations:
    grep -rn "{capability_keyword}" services/ --include="*.py" -l 2>/dev/null | head -10
    grep -rn "scheduler\|celery\|cron\|nightly\|periodic\|schedule" services/ --include="*.py" -l 2>/dev/null | head -10
    ```
    **Flag as POSSIBLE (HIGH) if**: A new file implements a capability (e.g., posting to Reddit, sending emails, syncing data) AND a search of existing services finds a scheduler, runner, or automated pipeline that already performs the same action. The risk: parallel systems create split ownership, dual authentication surface, and non-deterministic execution order.

    **What to look for**:
    - New file posts to a platform (Reddit, Twitter, Slack) → check if an existing service has a scheduler or crosspost runner for that platform
    - New file sends emails or notifications → check if a notification service or Herald already handles this
    - New file syncs or exports data → check if a worker or periodic job already owns this data flow
    - New file queries an external API on a schedule → check if an existing scheduler already polls that API

    **Confidence**: `POSSIBLE` — reviewer may not have full knowledge of all service capabilities. Flag for human verification. Escalate to `CONFIRMED HIGH` only if the existing code path is unambiguously doing the same thing (e.g., both files call the same third-party API endpoint to perform the same action).

    A new standalone script that duplicates a capability owned by an existing service creates split ownership: two code paths performing the same action, each with separate authentication surfaces and no coordination. The review passing on syntax and call signatures does not catch this — the question is whether the new file should exist at all. <!-- Added: forge#279 -->

11. **Pattern-completion check** *(conditional — when PR title contains "fix" AND the diff removes or narrows a condition or field gate in a router file)*: When a fix PR changes a condition that guards a function call or restricts a set of fields, grep for the same original (unfixed) condition in sibling files within the same router directory. A fix that corrects one router but leaves identical gates in sibling routers is incomplete — users of those endpoints still receive the original error.
    ```bash
    # Fresh shell per Bash call: re-declare the slice path (same value as protocols.md §1) and fail loudly if it is gone.
    SLICE_FILE="${TMPDIR:-/tmp}/forge-slice-6979-b608d60-security.diff"
    [ -f "$SLICE_FILE" ] || { echo "SLICE_FILE missing: $SLICE_FILE (materialize it per Evidence-Based Review Protocol §1)" >&2; exit 1; }
    # Identify the router directory of the changed file
    ROUTER_DIR=$(gh pr diff 6979 --name-only | grep -E "routers/.*\.py$" | head -1 | xargs dirname 2>/dev/null)

    # Extract removed condition lines from the diff
    REMOVED_CONDITIONS=$(grep -E '^-.*\bif\b.*\bor\b|^-.*\bif\b.*(and|:)\s*$' "$SLICE_FILE" | grep -v '^---' | sed 's/^-//' | head -5)

    if [ -n "$ROUTER_DIR" ] && [ -n "$REMOVED_CONDITIONS" ]; then
        echo "$REMOVED_CONDITIONS" | while IFS= read -r condition; do
            # Extract a key term from the condition to search for
            PATTERN=$(echo "$condition" | grep -oP '\b[a-z_]{5,}\b' | grep -v "^if$\|^or$\|^and$\|^not$\|^request$\|^self$" | head -1)
            if [ -n "$PATTERN" ]; then
                # Find changed files to exclude
                CHANGED=$(gh pr diff 6979 --name-only | tr '\n' ' ')
                # Search sibling files for the same pattern in a conditional context
                grep -rn "\b${PATTERN}\b" "$ROUTER_DIR" --include="*.py" | grep -E "\bif\b" | while read -r match; do
                    FILE=$(echo "$match" | cut -d: -f1)
                    # Skip files already changed in this PR
                    echo "$CHANGED" | grep -q "$FILE" && continue
                    echo "SEC: Residual unfixed gate pattern '$PATTERN' found in $match — sibling router may have the same bug as this fix addressed. Verify the condition is correct for all fields in scope."
                done
            fi
        done
    fi
    ```
    **Flag as CONFIRMED (HIGH) if**: The same condition pattern exists in a sibling router file AND that file is NOT in the PR diff. The sibling file has the same structural bug — users of that endpoint are still affected.

    **Flag as POSSIBLE (MEDIUM) if**: The pattern match is found but the surrounding context is ambiguous (e.g., the field appears in a different kind of condition or with different semantics).

    A condition fix that is limited to the most visible endpoint (the one generating observed errors) leaves users of sibling endpoints experiencing the original bug. The fix is structurally complete only when all callers of the gated operation have been verified. <!-- Added: forge#383 -->

## Step 4: Post Findings
```bash
gh pr comment 6979 --body "$(cat <<'EOF'
## Security & Code Quality Scan

### Risk Level: [LOW/MEDIUM/HIGH/CRITICAL]

### Security Findings
| Severity | Confidence | Finding | File:Line | Evidence |
|----------|------------|---------|-----------|----------|
| ... | ... | ... | ... | ... |

### Code Quality Issues
| Category | Issue | File:Line | Impact |
|----------|-------|-----------|--------|
| ... | ... | ... | ... |

### Files Reviewed
[List all files checked]

---
*Automated security & quality scan*

<!-- REVIEW-FINDINGS-START -->
<!-- FINDING:SEC-1|CONFIDENCE|SEVERITY|file.py:line|Summary -->
<!-- (add one FINDING line per issue found — include ALL confidence levels) -->
<!-- REVIEW-FINDINGS-END -->
EOF
)"
```

**Structured Findings**: Include the structured findings block above at the end of your comment. Your prefix: `SEC`. See the Structured Findings Protocol section above for format rules.
```

### Coverage Matrix — SEC Agent

| Defect Category | Check Item(s) | Status | Ref |
|----------------|---------------|--------|-----|
| SQL/command/template injection | Step 2.1 | COVERED | #210–#323 |
| SSRF via user-controlled URLs | Step 2.2 | COVERED | |
| Path traversal | Step 2.3 | COVERED | |
| Unsafe deserialization | Step 2.4 | COVERED | |
| Hardcoded secrets | Step 2.5 | COVERED | |
| XSS | Step 2.6 | COVERED | |
| Token privilege confusion | Step 2.7 | COVERED | |
| Unbounded resource consumption | Step 2.8 | COVERED | |
| Per-cycle production side effects | Step 2.10 | COVERED | #5238 |
| API information disclosure | Step 2.9 (a/b/c) | COVERED | #302 |
| Port bind address exposure | Step 2.5A | COVERED | #296 |
| Missing container USER directive | Step 2.5B | COVERED | #296 |
| Response header info leakage | Step 2.5C | COVERED | #302 |
| CI security scan gating | Step 2.5D | COVERED | #296 |
| In-memory rate limiter bypass | Step 2.5E | COVERED | |
| Cookie security flags | Step 2.5F | COVERED | |
| Credential fallbacks in config | Step 2.5G | COVERED | #301 |
| UID x volume ownership | Step 2.5H | COVERED | #323 |
| Error handling gaps | Step 3.1 | COVERED | |
| Resource leaks | Step 3.2 | COVERED | |
| Logic errors / off-by-one | Step 3.3 | COVERED | |
| Type safety (Optional without None check) | Step 3.4 | COVERED | |
| Runtime correctness (duplicate cols, bad regex) | Step 3.5 | COVERED | |
| Python scoping hazards (local import) | Step 3.6 | COVERED | |
| Callback signature mismatch | Step 3.7 | COVERED | #277 |
| Fix PR input-format coverage | Step 3.8 | COVERED | #190 |
| Scope creep detection | Step 3.9 | COVERED | #277 |
| Architectural fit (parallel systems) | Step 3.10 | COVERED | #279 |
| Pattern-completion for condition-fix PRs (sibling router check) | Step 3.11 | COVERED | #383 |
| Supply chain / dependency confusion | — | GAP | |
| Timing side-channels in auth | — | GAP | |

---



---

## Staging review (staging->main PR #6979, head b608d60b4471a65f0938044f95c6ea2a586e222d)

Your marker domain is `security`: start your comment with `<!-- FORGE:REVIEW-AGENT:security -->`, then the line `Reviewed-SHA: b608d60b4471a65f0938044f95c6ea2a586e222d`, and end it with the structured findings block. Post it with `forgedock review-staging 6979 --post-reviewer security --body-file <file>`: the tool writes that marker and the full SHA itself, from the launch manifest.

## Review scope
SCOPE_MODE=scoped. Line-level review is limited to CROSS_PR_FILES, the diffs of UNREVIEWED_COMMITS, and a runtime/deploy readiness checklist (required secrets and env vars present and documented, migration ordering and collisions, deploy wiring and workflow sibling drift). Report every finding you see with its severity and file, whatever file or commit it lives in; a CRITICAL or HIGH finding is always kept. Safety-domain agents (Security, Auth, Billing, Concurrency, Database) still read the whole diff of any in-scope file. Report the scope used in your comment.
REVIEWED_SUMMARY: 0 PR(s) with 0 commit(s) were reviewed at lane merge: trusted, their diffs are not re-read.
UNREVIEWED_COMMITS: b608d60b4471a65f0938044f95c6ea2a586e222d 459df46e9040a55c58d760b93ca061aeb67c4f7d c197c9d46ae9fde16ddb227a7d308354a6addbe0 38cd62e164a66a0e8439ba063fa21e2151c00940 fa41f1c2fbef762d430d6c40680c8fc3d15c1dd0 81d64b900ff4bb91531a9dfb194c139058c2f817 d0abe6475925f09b0062af3e956e5e47880dfd18 9093f8f300c01339d153a9d344db3b8010a27164 4a330f37a0d2c08ac26c30f6997424ac7af01248 31c3a17fa1f3ebb4be97830955fcaa0b798ed851 1da8f79009a1362bde090a50685a7ca9ec586018 c1530931b9e479682e1cfc4082ad4196ade030d1 d105f853f979682bd5d8a80eab2cba8932408481 819f8047edc7ee0f15b7d690cfec7f3cd1caf15b e279186c34a9b34600ebde9bbb98c4c7244af340 82815aa2d6168f666f7fd1bddd438db8a12faa8c 81c8b25746440a013c1cd234887500d104932906 4cdcc1f7262485e4d4b5d3f172c2e327582d23f1 5c9fb527291e5b78aa78bed76bdf6cb588e0cb4f c5191c3478e2dc9e46bb4ab374447a79850131ea 0c438bd164c116bbb57ed4aac9d76552ec780338 878e93999f529459a033b19f93c31400c45d998d dd960bc4ce5e11621b907c1e6e1ff8ba914c7205 fdaef944c44a3bfdf5b9d80fd3fef56544ac755a a979a79e8b2cad67a80eb6fd04855cc405332475 8376becc099b8cb30479ad9ee16086ce701c67b6 219f0ead43c3e05a7684c6658a69151e097df8b5 f77ad6519bd133dffbc6cb6e5a4239da1ab7b643 63ad6ec44ada47bb200c40093c93664fdcd696e3 9c30d43ef0f95b6ff38e78812f143ae2aedd5953 c7268d4c7e716aa24d8469b8415b164ba5c27b9f 2840f05a3a7e5fff156371d541432e0a4f80f812 6e545c27086c012d181ae824575f7da9c4172268 d4d62fba86d1c06d7d8051a6edc621a6137787e1 364c4144262d107ab117391912990b52ae7265bb
CROSS_PR_FILES: bin/engine-cli.mjs bin/lean/engine-filed.test.mjs bin/lean/lean.mjs bin/lean/lean.test.mjs bin/lean/live-reconcile.mjs bin/lean/live-reconcile.test.mjs bin/lean/thin.mjs bin/lean/thin.test.mjs devdocs/modules/lean.md
DEPLOY_WIRING_FILES: .github/workflows/ci.yml .github/workflows/dco.yml

Read-only git rule: never run `git checkout`, `git switch`, `git reset`, `git stash`, or `git merge` in the main checkout (the shared primary working tree). Inspect PR code with `git show <sha>:<path>`, `gh pr diff`, `gh api`, or a per-PR worktree (`git worktree add --detach`) you remove afterward.
