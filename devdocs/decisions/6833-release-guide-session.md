---
status: fresh
anchor: bin/lean/release-guide.mjs
created: 2026-12-09
---

# ForgeDock owns the release workflow: one guide, injected into every session, doctor flags folklore (#6833, epic #6828)

Status: accepted (slice 4).

## Context
Downstream repos wrote their own release procedure into CLAUDE.md / AGENTS.md ("freeze staging during a release", "never merge to main", hand promotion steps, pause batches). Agents followed that instead of `forgedock release`, which is what kept staging frozen.

## Decision
- `docs/RELEASES.md` is the single guide (ships in the package). It states the rules and the three promotion modes.
- The SessionStart hook (managed-active) appends a "Releases" section rendered by `release-guide.mjs` `renderReleasesSection` from the repo's own forge.yaml (`branches.*`, `release.mode`, `release.promotion`, `release.auto_merge`), plus one line when the scan finds folklore. Values are sanitized; a failed import drops only that block.
- `release.promotion: auto | owner` (forge.yaml). `auto` = the tool merges on GATE_PASS; `owner` = the tool stops at GATE_PASS and prints the merge command, and neither `--merge` nor `auto_merge` overrides it (an agent that passes `--merge` must not decide who promotes). Unset keeps today's `auto_merge`/`--merge` behaviour, so default flows are unchanged.
- `scanInstructionFiles` (doctor check "Release instructions" and the session line) reads CLAUDE.md, .claude/CLAUDE.md, AGENTS.md, devdocs/WORKFLOW.md, docs/WORKFLOW.md, WORKFLOW.md, .github/copilot-instructions.md and one level of `@file.md` imports. Line patterns: freeze staging, pause batches for a release, hand promotion, never-merge-to-default, "release procedure" headings. A line that already points at `forgedock release` / RELEASES.md is skipped. Warning only; it never edits the downstream repo.
- review-pr-staging, deploy-info and orchestrate safety point at the guide instead of restating rules.

## Rejected
- Rewriting the downstream repo's files: ForgeDock does not edit what it does not own.
- Treating `--merge` as the owner's consent under `promotion: owner`: the flag is what an agent passes.
- A model-judged conflict check: line patterns are deterministic, cheap and fail toward a warning, not a block.
