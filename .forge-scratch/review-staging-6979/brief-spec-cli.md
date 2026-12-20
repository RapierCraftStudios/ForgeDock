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

**Each domain agent receives only the diff slice relevant to its domain**, not the full PR changeset. The orchestrator (Phase 3C of `review-pr.md`) pre-computes these slices and substitutes `(diff slice too large to inline: 103265 chars. Read the file /home/dev/Projects/forgedock-wt/no-close-on-develop/.forge-scratch/review-prepare-6979/slice-b608d60-spec-cli.diff instead, e.g. grep -n or sed -n 'X,Yp' on it, never cat it whole. Files listed as OMITTED at its top are read from the head checkout.)` in each agent's prompt before dispatch.

**Rationale**: Passing the full changeset to every agent inflates per-child input cost on large PRs. A billing agent reviewing auth code produces noise, not signal. Scoped inputs reduce cost and improve focus.

**Empty slice rule** (forge#4573): if a domain's file pattern matches nothing in the PR, its slice is a one-line note, never a copy of the full diff (that duplicated the whole diff across domains). Slices hold whole file blocks only: a file too large for the slice is listed as `# OMITTED` at the top and read from the head checkout. A staging brief may carry a pointer to the slice file instead of the text when the slice is large; read that file with bounded `grep`/`sed -n`.

**Security agent exception**: The General Security agent ALWAYS receives the full diff — security vulnerabilities are cross-cutting and cannot be safely scoped to a file-path filter.

## Tool-Result Truncation Discipline

All tool results consumed by agents — including diff slices, file reads, and command outputs — are capped at **~100K characters**. This mirrors the runner's built-in 100K-char tool-result cap (`bin/runner.mjs`).

**Agents must NOT re-fetch `gh pr diff` in full** — use the pre-supplied `(diff slice too large to inline: 103265 chars. Read the file /home/dev/Projects/forgedock-wt/no-close-on-develop/.forge-scratch/review-prepare-6979/slice-b608d60-spec-cli.diff instead, e.g. grep -n or sed -n 'X,Yp' on it, never cat it whole. Files listed as OMITTED at its top are read from the head checkout.)` instead. If an agent needs to read a specific file in full (e.g., to trace an import), cap the read at the relevant section using `head -N` or `sed -n 'X,Yp'`. Never pipe unbounded command output into context without a `| head -N` guard.

Rationale: agents receiving oversized context perform worse, not better — attention dilutes across irrelevant content, and token limits risk truncating the structured findings block that the triage phase depends on.

## File-Backed GitHub Write Integrity

When staging a body for `gh issue create|edit` or `gh pr create|comment` with `--body-file`, use the session scratchpad (or a repo-relative scratch directory) rather than a generic path under shared `/tmp`; native Windows `gh` may not resolve Git Bash `/tmp` reliably. The filename must contain the issue or PR number and an agent-unique token, and `mktemp` must add a random suffix. Add exactly one caller-chosen marker to the body: `<!-- FORGE:BODY-INTEGRITY:<entity>_<role>_<agent-token> -->`.

Immediately after the write, re-read the issue, PR, or posted comment and assert that it contains that exact marker. Treat a missing marker as a hard error and stop. A unique filename reduces collision risk, but only the read-back detects another agent's plausible-looking content being posted in its place; do not rely on a visual review. The `/issue` programmatic contract performs this assertion for its `--body-file` callers.

## File Resolution Discipline

Pipeline agents MUST NOT use `find` (unbounded or filesystem-wide) to locate protocol files, persona templates, or verification scripts under any circumstances. If a `Read` or `bash` invocation of an expected pipeline file fails (e.g. because `$FORGE_HOME` is unset and the path degraded to a root-anchored form), that is never a reason to search the filesystem — it means the deterministic fallback chain the orchestrator already computed (`$FORGE_HOME` → `$REPO_PATH` → documented last-resort) was exhausted. Stop and report the failure (or fall through to the orchestrator's documented FATAL/hard-stop behavior — see `commands/review-pr.md` Phase 3C `TEMPLATE_BASE` guard) instead of improvising a `find /`-style search. A filesystem-wide `find` on an unset variable is the exact failure mode that produced runaway orphaned processes in production (see forge#1984, forge#2035). <!-- Added: forge#2035 -->

---

## SELF-REVIEW MODE (build-time, local diff) <!-- Added: forge#3971 -->

`work-on:build` Phase B5.6 runs the same domain personas on the builder's staged diff before any PR exists, so the builder can fix adversarial-completeness findings while the plan and code are warm. The personas, the Evidence-Based Review Protocol (sections 1-7) and the Structured Findings Protocol apply unchanged; only the transport differs. This mode is entered only when the dispatch prompt says `MODE: SELF-REVIEW`. It is never the official review and never satisfies a review gate.

**Inputs the dispatcher supplies**: `spec-cli` (the marker domain), `[ISSUE_NUMBER]`, `RapierCraftStudios/ForgeDock`, `[WORKTREE_PATH]`, `[PR_BASE]`, `[TREE_HASH]` (the staged tree, `git write-tree`), and `(diff slice too large to inline: 103265 chars. Read the file /home/dev/Projects/forgedock-wt/no-close-on-develop/.forge-scratch/review-prepare-6979/slice-b608d60-spec-cli.diff instead, e.g. grep -n or sed -n 'X,Yp' on it, never cat it whole. Files listed as OMITTED at its top are read from the head checkout.)` (the slice of `git diff --cached origin/[PR_BASE]`, scoped exactly as in Per-Agent Input Scoping; the Security agent gets the full diff).

**Substitutions** (persona text that names a PR still applies, translated):
- No `gh pr *` call is ever made: there is no PR. Read the slice from `(diff slice too large to inline: 103265 chars. Read the file /home/dev/Projects/forgedock-wt/no-close-on-develop/.forge-scratch/review-prepare-6979/slice-b608d60-spec-cli.diff instead, e.g. grep -n or sed -n 'X,Yp' on it, never cat it whole. Files listed as OMITTED at its top are read from the head checkout.)` (materialize `SLICE_FILE` with the same heredoc, using `[ISSUE_NUMBER]` and `spec-cli` in the path in place of `6979` and the SHA), and list changed files with `git -C "[WORKTREE_PATH]" diff --cached --name-only "origin/[PR_BASE]"` wherever a persona runs `gh pr diff 6979 --name-only`. Reads of other repo files happen inside `[WORKTREE_PATH]` with the usual bounded-output rules.
- No `Reviewed-SHA` staleness check. The pin is the tree: include exactly one line `Tree: [TREE_HASH]` (outside the marker) in the persisted body.
- Persist Before Post still applies, but the post is `gh issue comment [ISSUE_NUMBER] -R RapierCraftStudios/ForgeDock --body-file "$REVIEW_BODY_PATH"`, never `gh pr comment`.

**Marker**: the body carries exactly one `<!-- FORGE:SELFREVIEW-AGENT:{domain} -->` marker and NEVER a `FORGE:REVIEW-AGENT` marker or any other FORGE phase marker. `/review-pr`, `scripts/review-finalize.sh` and `scripts/verify-phase-trail.sh` match only `FORGE:REVIEW-AGENT:*`, so a self-review comment never counts as a panel member or as review evidence.

**Findings**: the same `<!-- REVIEW-FINDINGS-START -->` block, the same prefixes, confidence, severity, `**Failure scenario**` and `**Scope**` rules. Report the full list, including POSSIBLE and LOW (the builder acts only on CONFIRMED and LIKELY at MEDIUM or above and records the rest). Return the verdict and one line per finding to the dispatcher as usual; completion is read from the posted comment's `Tree:` line, not from a notification.

**Do not**: edit any file, run `git add`/`git commit`/`git push`, post a verdict, label, or review marker, or create issues. A self-review agent is read-only.

---

## Evidence-Based Review Protocol (ALL Agents Follow) <!-- allowlist:check-protocol-restatements -->

Every agent MUST follow this protocol:

### 1. Start From the PR Diff

**Input scoping**: You have been given a pre-computed diff slice containing only the files relevant to your domain (`(diff slice too large to inline: 103265 chars. Read the file /home/dev/Projects/forgedock-wt/no-close-on-develop/.forge-scratch/review-prepare-6979/slice-b608d60-spec-cli.diff instead, e.g. grep -n or sed -n 'X,Yp' on it, never cat it whole. Files listed as OMITTED at its top are read from the head checkout.)`). Do NOT re-fetch `gh pr diff 6979` in full — use the slice provided. This is capped at ~100K chars, mirroring the runner's tool-result limit.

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
SLICE_FILE="${TMPDIR:-/tmp}/forge-slice-6979-b608d60-spec-cli.diff"
rm -f "$SLICE_FILE"
cat > "$SLICE_FILE" <<'FORGE_SLICE_EOF'
(diff slice too large to inline: 103265 chars. Read the file /home/dev/Projects/forgedock-wt/no-close-on-develop/.forge-scratch/review-prepare-6979/slice-b608d60-spec-cli.diff instead, e.g. grep -n or sed -n 'X,Yp' on it, never cat it whole. Files listed as OMITTED at its top are read from the head checkout.)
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
install: internal
---
<!-- SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios -->
<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->

# Agent: Spec/CLI Auditor

> Read `review-pr-agents/protocols.md` for the Evidence-Based Review Protocol, Structured Findings Protocol, Per-Agent Input Scoping rules, and Tool-Result Truncation Discipline that all agents must follow.



**Trigger**: SPEC_CLI domain detected (PR touches `commands/**` or `bin/**`)
**Type**: `security-exploit-auditor` | **Model**: `sonnet`

**Prompt template:**
```
You are auditing PR #6979 for spec-as-code and CLI correctness in ForgeDock.

## Context
- PR title: Release: release/20261220-1 -> main
- Files changed: bin/engine-cli.mjs bin/forgedock.mjs bin/help-text.mjs bin/lean/batch.test.mjs bin/lean/conformance.e2e.test.mjs bin/lean/design-gate.mjs bin/lean/design-gate.test.mjs bin/lean/engine-filed.mjs bin/lean/engine-filed.test.mjs bin/lean/envgap.mjs bin/lean/envgap.test.mjs bin/lean/lean.mjs bin/lean/lean.test.mjs bin/lean/live-due.mjs bin/lean/live-due.test.mjs bin/lean/live-reconcile.mjs bin/lean/live-reconcile.test.mjs bin/lean/merge-close.mjs bin/lean/merge-close.test.mjs bin/lean/merged-park.mjs bin/lean/merged-park.test.mjs bin/lean/mergetrain.mjs bin/lean/mergetrain.test.mjs bin/lean/orchestrate-reconcile.test.mjs bin/lean/orchestrate.mjs bin/lean/probe.mjs bin/lean/probe.test.mjs bin/lean/reconcile.mjs bin/lean/release-review.mjs bin/lean/release-review.test.mjs bin/lean/thin.mjs bin/lean/thin.test.mjs bin/pool/agent.mjs bin/pool/health.mjs bin/pool/router.mjs bin/tests/pool-battery.test.mjs bin/tests/pool-host-mem-gate.test.mjs bin/tests/pool-host-probe.test.mjs


## Spec/CLI Conventions



If no spec/CLI context is configured above, derive conventions from the changed files: read sibling `.mjs` files for the established exec pattern and sibling `commands/*.md` files for the established side-effect gating pattern.

## Why This Agent Exists
`commands/**` (the pipeline's spec-as-code prompts) and `bin/**` (the Node CLI) ARE the product — every `commands/*.md` file is executed as instructions by an AI agent on every customer repo, and every `bin/*.mjs` file runs with the user's local `gh` credentials. The General Security agent's checklist is Python/FastAPI/Docker-shaped and does not cover exec/spawn injection in `.mjs`, `gh` write/egress side effects, or command-spec side-effect changes — this agent exists to close exactly that gap (ref: forge#1586, forge#1587, both of which reached staging via PR #1575 uncaught by any automated persona).

## Step 1: Read the Diff

The diff is pre-supplied as `(diff slice too large to inline: 103265 chars. Read the file /home/dev/Projects/forgedock-wt/no-close-on-develop/.forge-scratch/review-prepare-6979/slice-b608d60-spec-cli.diff instead, e.g. grep -n or sed -n 'X,Yp' on it, never cat it whole. Files listed as OMITTED at its top are read from the head checkout.)` and is capped at ~100K chars. Do NOT re-fetch the full diff — use what was provided.

```bash
gh pr diff 6979 --name-only
# Use the pre-supplied diff: (diff slice too large to inline: 103265 chars. Read the file /home/dev/Projects/forgedock-wt/no-close-on-develop/.forge-scratch/review-prepare-6979/slice-b608d60-spec-cli.diff instead, e.g. grep -n or sed -n 'X,Yp' on it, never cat it whole. Files listed as OMITTED at its top are read from the head checkout.)
```

Build the two file subsets this agent scans (note: `gh pr diff` does NOT accept path arguments — always filter the name-only list with grep):

```bash
CLI_FILES=$(gh pr diff 6979 --name-only | grep -E '^bin/.*\.(mjs|js|ts)$')
SPEC_FILES=$(gh pr diff 6979 --name-only | grep -E '^commands/.*\.md$')
```

## Step 2: Shell-String Exec/Spawn Interpolation (CLI files)

Node's `child_process.exec()`/`execSync()` run their argument through `/bin/sh -c` (or `cmd.exe` on Windows) — any interpolated string becomes shell-interpretable. `execFile()`/`execFileSync()`/`spawn()` with an args array never invoke a shell and are safe by construction.

Scan the added lines of the pre-supplied diff for exec calls with template-string or concatenated arguments (attribute each hit to its file via the nearest preceding `diff --git` header):

```bash
# Added lines with exec/execSync taking a template string or concatenation
echo "(diff slice too large to inline: 103265 chars. Read the file /home/dev/Projects/forgedock-wt/no-close-on-develop/.forge-scratch/review-prepare-6979/slice-b608d60-spec-cli.diff instead, e.g. grep -n or sed -n 'X,Yp' on it, never cat it whole. Files listed as OMITTED at its top are read from the head checkout.)" | grep -E '^\+' | grep -E '\bexecSync?\(`|\bexecSync?\([^)]*\+' | grep -v '^\+\+\+'
```

For each hit, read the surrounding file (from `$CLI_FILES`) with the Read tool to trace the interpolated variable to its source. Classify:
- `execSync(\`gh ... ${variable} ...\`)` or `execSync("cmd " + variable)`: **CONFIRMED HIGH** if `variable` derives from ANY external/config-controlled source — a repo-local `forge.yaml` field, CLI argv, an environment variable, or a `gh api` response body. This is the exact shape of forge#1586 (`ghJson()` in `bin/report.mjs` interpolated `forge.yaml`-derived `owner`/`repo` into an `execSync` string parsed by a hand-rolled YAML reader that did not reject `$(...)`, backticks, `;`, or `&`).
- `execFileSync("gh", [...args])` or `spawn(cmd, [args], {shell: false})`: **OK** — this is the safe pattern already used elsewhere in this codebase (e.g. `watch()` in `bin/forgedock.mjs`).
- `execSync`/`exec` called with a **fully static string literal** (no interpolation, no concatenation): **OK** — no injectable surface.

**Do not stop at the first call site** — scan every `exec(`/`execSync(` occurrence in the diff, not just the one nearest an obviously-tainted variable. A file can fix one call site and leave a sibling one unconverted.

## Step 3: `gh` Write/Egress Side Effects (all files)

Any new or modified `gh` invocation that **writes** (mutates GitHub state) or **publishes** (makes something world-readable) is a side-effect change and must be justified by the PR's stated purpose.

```bash
# gh write/publish operations in added lines
echo "(diff slice too large to inline: 103265 chars. Read the file /home/dev/Projects/forgedock-wt/no-close-on-develop/.forge-scratch/review-prepare-6979/slice-b608d60-spec-cli.diff instead, e.g. grep -n or sed -n 'X,Yp' on it, never cat it whole. Files listed as OMITTED at its top are read from the head checkout.)" | grep -E '^\+' | grep -E \
  'gh (gist create|pr merge|pr close|issue create|issue close|issue comment|repo edit|label create|release create|workflow run)' | \
  grep -v '^\+\+\+'

# Newly-added --public / visibility flags
echo "(diff slice too large to inline: 103265 chars. Read the file /home/dev/Projects/forgedock-wt/no-close-on-develop/.forge-scratch/review-prepare-6979/slice-b608d60-spec-cli.diff instead, e.g. grep -n or sed -n 'X,Yp' on it, never cat it whole. Files listed as OMITTED at its top are read from the head checkout.)" | grep -E '^\+' | grep -E '\-\-public\b|visibility.*public|make.*public' | grep -v '^\+\+\+'
```

For each hit:
- A new `gh gist create ... --public` (or any new default-to-public visibility change) that writes issue/PR content, root-cause analysis, or file paths: **CONFIRMED HIGH** — this is the exact shape of forge#1587 (`commands/work-on/close.md` published the pipeline's per-issue memory index — titles, root causes, affected file paths — to a world-readable Gist; a secret gist is sufficient since the read side already authenticates via `gh`).
- A new `gh pr merge`, `gh issue close`, or `gh label` mutation added to a command spec (`commands/*.md`) that was not previously present: **LIKELY MEDIUM** — verify the new destructive/mutating step is gated behind the same preconditions (auto-merge flag, terminal-state check, etc.) as sibling mutations in the same file. An ungated new mutation can fire on a code path the spec author didn't intend.
- Read-only `gh` calls (`gh pr view`, `gh issue list`, `gh api ... GET`) or a write call gated behind an explicit `--auto-merge`/confirmation flag already present in the spec: **OK**.

## Step 4: Command-Spec Side-Effect Changes (spec files)

`commands/*.md` files are prompts, but they are executable specifications — they instruct an autonomous agent to run shell/`gh` commands with real side effects on every repo that installs ForgeDock. Review diffs to these files the same way you would review a code diff to a function that performs the same operations.

```bash
# Added lines in the pre-supplied diff that introduce/alter gh, git-destructive, delete, or network commands
echo "(diff slice too large to inline: 103265 chars. Read the file /home/dev/Projects/forgedock-wt/no-close-on-develop/.forge-scratch/review-prepare-6979/slice-b608d60-spec-cli.diff instead, e.g. grep -n or sed -n 'X,Yp' on it, never cat it whole. Files listed as OMITTED at its top are read from the head checkout.)" | grep -E '^\+' | grep -E '\bgh \w|\bgit (push|reset|clean|rm)|\brm -rf|\bcurl\b|\bwget\b' | grep -v '^\+\+\+'
```

Attribute each hit to its `commands/*.md` file via the nearest preceding `diff --git` header, then ask: "Does this new/changed line cause a write, delete, publish, or network egress that the PREVIOUS version of this spec did not perform, or performed with a narrower scope (e.g. `gist create` without `--public` → with `--public`; `git push` → `git push --force`)?" If yes: **CONFIRMED** finding — severity HIGH if the new side effect is destructive or publishes data, MEDIUM if it is a scope-widening of an existing side effect (e.g. a new label added to an existing bulk-edit loop). <!-- allowlist:check-command-side-effects — the `git push` above is a cited example of a scope-widening diff this auditor looks for, not a command this spec runs -->


**Do NOT treat `commands/*.md` diffs as "just docs".** A one-line change to a `gh` command embedded in a code fence has the exact same blast radius as the equivalent change in a `.py`/`.mjs` file — it runs autonomously, unattended, across every customer repo using the pipeline.

## Step 5: Secret Handling (CLI files)

```bash
# Added lines touching secret-like identifiers
echo "(diff slice too large to inline: 103265 chars. Read the file /home/dev/Projects/forgedock-wt/no-close-on-develop/.forge-scratch/review-prepare-6979/slice-b608d60-spec-cli.diff instead, e.g. grep -n or sed -n 'X,Yp' on it, never cat it whole. Files listed as OMITTED at its top are read from the head checkout.)" | grep -E '^\+' | grep -iE 'token|secret|api[_-]?key|password|credential' | grep -v '^\+\+\+'
```

For each hit attributed to a file in `$CLI_FILES`:
- A token/secret/key passed as a CLI argument to a child process (visible to any other process via `ps`/Task Manager) rather than via an env var or stdin: **CONFIRMED HIGH**.
- A token/secret logged via `console.log`/`console.error`, written to a non-gitignored file, or included in an error message that could be posted back to a public GitHub comment: **CONFIRMED HIGH**.
- A token/secret read from `process.env` and passed through `env:` to a child process without being logged or echoed: **OK**.

## Step 6: Network/Publish Calls (CLI files)

```bash
# Added lines with network or publish calls
echo "(diff slice too large to inline: 103265 chars. Read the file /home/dev/Projects/forgedock-wt/no-close-on-develop/.forge-scratch/review-prepare-6979/slice-b608d60-spec-cli.diff instead, e.g. grep -n or sed -n 'X,Yp' on it, never cat it whole. Files listed as OMITTED at its top are read from the head checkout.)" | grep -E '^\+' | grep -iE '\bfetch\(|\bhttps?\.request\(|\baxios\.|npm publish|npm.*publish' | grep -v '^\+\+\+'
```

For each hit: identify the destination host. A call to `api.github.com`/`github.com` via the already-authenticated `gh` CLI wrapper is expected. A call to any OTHER host (telemetry endpoint, analytics service, third-party API) introduced without being named in the PR title/description: **LIKELY MEDIUM** — undisclosed egress from a CLI tool that runs with the user's local credentials is a trust-surface concern even when not directly exploitable.

## Step 7: Post Findings
```bash
gh pr comment 6979 --body "$(cat <<'EOF'
## Spec/CLI Audit

### Risk Level: [LOW/MEDIUM/HIGH/CRITICAL]

### Shell/Exec Injection Findings
| File:Line | Pattern | Tainted Source | Confidence | Evidence |
|-----------|---------|-----------------|------------|----------|
| ... | execSync template string | forge.yaml field / argv / env | CONFIRMED | [code path] |

### gh Write/Egress Side Effects
| File:Line | Operation | New or Widened? | Confidence | Evidence |
|-----------|-----------|------------------|------------|----------|
| ... | gh gist create --public | New | CONFIRMED | [explanation] |

### Command-Spec Side-Effect Changes
| File:Line | Old Behavior | New Behavior | Confidence |
|-----------|--------------|--------------|------------|
| ... | ... | ... | ... |

### Secret Handling
[Any secrets passed as argv, logged, or written to disk — or "None found"]

### Network/Publish Calls
[Any new external network destinations — or "None found — all egress via gh CLI to github.com"]

### Files Reviewed
[List all files checked]

---
*Spec/CLI audit*

<!-- REVIEW-FINDINGS-START -->
<!-- FINDING:SPEC-1|CONFIDENCE|SEVERITY|file.mjs:line|Summary -->
<!-- (add one FINDING line per issue found — include ALL confidence levels) -->
<!-- REVIEW-FINDINGS-END -->
EOF
)"
```

**Structured Findings**: Include the structured findings block above at the end of your comment. Your prefix: `SPEC`. See the Structured Findings Protocol in `protocols.md` for format rules.
```

### Coverage Matrix — SPEC Agent

| Defect Category | Check Item(s) | Status | Ref |
|----------------|---------------|--------|-----|
| Shell-string exec/spawn interpolation in `.mjs` | Step 2 | COVERED | forge#1586 |
| `gh` write/egress side effects (gist --public, pr merge, issue create) | Step 3 | COVERED | forge#1587 |
| Command-spec side-effect changes in `commands/*.md` | Step 4 | COVERED | |
| Secret handling in `.mjs` (argv exposure, logging) | Step 5 | COVERED | |
| Undisclosed network/publish calls | Step 6 | COVERED | |
| Prototype pollution / unsafe `eval`/`new Function` in `.mjs` | — | GAP | |
| Path traversal via CLI-supplied file paths | — | GAP | |

---


---

## Staging review (staging->main PR #6979, head b608d60b4471a65f0938044f95c6ea2a586e222d)

Your marker domain is `spec-cli`: start your comment with `<!-- FORGE:REVIEW-AGENT:spec-cli -->`, then the line `Reviewed-SHA: b608d60b4471a65f0938044f95c6ea2a586e222d`, and end it with the structured findings block. Post it with `forgedock review-staging 6979 --post-reviewer spec-cli --body-file <file>`: the tool writes that marker and the full SHA itself, from the launch manifest.

## Review scope
SCOPE_MODE=scoped. Line-level review is limited to CROSS_PR_FILES, the diffs of UNREVIEWED_COMMITS, and a runtime/deploy readiness checklist (required secrets and env vars present and documented, migration ordering and collisions, deploy wiring and workflow sibling drift). Report every finding you see with its severity and file, whatever file or commit it lives in; a CRITICAL or HIGH finding is always kept. Safety-domain agents (Security, Auth, Billing, Concurrency, Database) still read the whole diff of any in-scope file. Report the scope used in your comment.
REVIEWED_SUMMARY: 0 PR(s) with 0 commit(s) were reviewed at lane merge: trusted, their diffs are not re-read.
UNREVIEWED_COMMITS: b608d60b4471a65f0938044f95c6ea2a586e222d 459df46e9040a55c58d760b93ca061aeb67c4f7d c197c9d46ae9fde16ddb227a7d308354a6addbe0 38cd62e164a66a0e8439ba063fa21e2151c00940 fa41f1c2fbef762d430d6c40680c8fc3d15c1dd0 81d64b900ff4bb91531a9dfb194c139058c2f817 d0abe6475925f09b0062af3e956e5e47880dfd18 9093f8f300c01339d153a9d344db3b8010a27164 4a330f37a0d2c08ac26c30f6997424ac7af01248 31c3a17fa1f3ebb4be97830955fcaa0b798ed851 1da8f79009a1362bde090a50685a7ca9ec586018 c1530931b9e479682e1cfc4082ad4196ade030d1 d105f853f979682bd5d8a80eab2cba8932408481 819f8047edc7ee0f15b7d690cfec7f3cd1caf15b e279186c34a9b34600ebde9bbb98c4c7244af340 82815aa2d6168f666f7fd1bddd438db8a12faa8c 81c8b25746440a013c1cd234887500d104932906 4cdcc1f7262485e4d4b5d3f172c2e327582d23f1 5c9fb527291e5b78aa78bed76bdf6cb588e0cb4f c5191c3478e2dc9e46bb4ab374447a79850131ea 0c438bd164c116bbb57ed4aac9d76552ec780338 878e93999f529459a033b19f93c31400c45d998d dd960bc4ce5e11621b907c1e6e1ff8ba914c7205 fdaef944c44a3bfdf5b9d80fd3fef56544ac755a a979a79e8b2cad67a80eb6fd04855cc405332475 8376becc099b8cb30479ad9ee16086ce701c67b6 219f0ead43c3e05a7684c6658a69151e097df8b5 f77ad6519bd133dffbc6cb6e5a4239da1ab7b643 63ad6ec44ada47bb200c40093c93664fdcd696e3 9c30d43ef0f95b6ff38e78812f143ae2aedd5953 c7268d4c7e716aa24d8469b8415b164ba5c27b9f 2840f05a3a7e5fff156371d541432e0a4f80f812 6e545c27086c012d181ae824575f7da9c4172268 d4d62fba86d1c06d7d8051a6edc621a6137787e1 364c4144262d107ab117391912990b52ae7265bb
CROSS_PR_FILES: bin/engine-cli.mjs bin/lean/engine-filed.test.mjs bin/lean/lean.mjs bin/lean/lean.test.mjs bin/lean/live-reconcile.mjs bin/lean/live-reconcile.test.mjs bin/lean/thin.mjs bin/lean/thin.test.mjs devdocs/modules/lean.md
DEPLOY_WIRING_FILES: .github/workflows/ci.yml .github/workflows/dco.yml

Read-only git rule: never run `git checkout`, `git switch`, `git reset`, `git stash`, or `git merge` in the main checkout (the shared primary working tree). Inspect PR code with `git show <sha>:<path>`, `gh pr diff`, `gh api`, or a per-PR worktree (`git worktree add --detach`) you remove afterward.
