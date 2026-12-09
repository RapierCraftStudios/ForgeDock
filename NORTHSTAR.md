# ForgeDock North Star

> Always loaded (via `CLAUDE.md` / `AGENTS.md`). If something here conflicts with a command spec, a config default or a gate, this file wins: fix the other thing. Every rule below has an enforcement line. A rule with no enforcement is a wish, so add the enforcement or delete the rule.

## What ForgeDock is

**Outcome-based development.** Point it at an issue and get the outcome the issue asked for: a working fix, a feature, a research report, an investigation, a design, a decision. It stays verified against the real thing and recorded so the next agent builds on it.

The model does the work. Plain Claude Code is already good at writing code. ForgeDock exists for what an agent cannot be trusted to do for itself:

1. **Register.** GitHub is the single register of what is wanted, who is on it, what was tried and what happened. Any run can resume from GitHub alone. Work already claimed (an open PR, an assignee, a running lane) is not started twice.
2. **History in the prompt.** Every lane starts from the full relevant history: prior attempts and why they failed, related issues, decisions, recurrences. This is the auto-prompter, and it is the core value. History is ranked by relevance, never cut to fit an arbitrary number.
3. **Independent verification against the real thing.** Done is decided by a check the builder did not write and cannot grade: the running stack, the real endpoint, a fail-to-pass oracle, a production signal. A builder's own tests are evidence, not proof.
4. **Close on outcome.** An issue closes when its outcome is verified, not when a PR merges. A miss reopens with the numbers and the attempt history attached.

Everything else (phases, gates, routing, review passes, per-issue tests) is optional. It stays only while it measurably improves the scorecard.

**For:** builders and teams who want production-grade results from AI agents without supervising every step.

## What "good" means: the scorecard

The bar is **beat a plain agent on the same model, on every issue class**. Plain Claude Code pointed at the issue number is the control. On a fixed, versioned bench of real issues (tiny bugs, features, investigations; #6743), every release reports:

| Metric | Target |
|---|---|
| Outcome pass rate (real check / oracle / metric) | above the plain arm, every class |
| Blind judge vs plain arm (both orders, graded against the acceptance criteria, not diff size) | ForgeDock wins every class |
| Cost and wall time per issue | at or below the plain arm's median |
| Human touches per issue (`needs-human`, manual fixes after merge) | → 0 |
| Recurrence (the same problem reopened or refiled within 30 days) | → 0 |
| CI minutes added per merged change | ≤ 0 (no growth in tests that never fail) |

**Enforcement:** the bench runs before a release. A release whose scorecard regresses on any class without a recorded reason does not ship.

## Non-negotiables

1. **Process earns its place.** A phase, gate, check or agent ships only if the bench shows it improves the scorecard, or holds it level at lower cost. Where the plain arm ties, that class takes the thin path.
   *Enforcement:* an engine change PR cites a bench delta, or is labelled `no-behaviour-change`.
2. **No arbitrary limits on what the model sees.** No token budgets on prompts, history, diffs or evidence. Only safety ceilings against runaway cost or API hard limits, and each one states its reason and logs what it dropped.
   *Enforcement:* no test asserts a prompt or context size. Truncation emits `*_TRUNCATED` events (#6734).
3. **Deterministic done, judgment in the work.** Facts (paths, states, diffs, check results) come from scripts. Decisions about the issue come from the model: what output it needs, how to verify it, which path to take. Routing is never a regex over issue text with numeric caps.
4. **No permanent shadow.** Shadow or A/B mode is a calibration period with an owner, an exit metric and an end date.
   *Enforcement:* every mode flag declares `until:` and an exit metric; past-due flags fail CI.
5. **CI is for the product, not the ticket.** CI holds full-stack and contract tests of the product. Per-issue tests that only replay the builder's assumption are not added. Tests that never fail are pruned. Verification of a single change runs after the build, against the real thing, and is not committed to CI.
6. **Never lose work.** Nothing destroys uncommitted work or a running agent's directory without first saving it and stopping the agent.
7. **Use the target repo's own truth.** Its toolchain, lint, boundaries, architecture docs and CI are authoritative. ForgeDock runs them and doesn't reimplement them.
8. **Codebase-agnostic.** Fixes are generic (any repo, any language). Downstream repos are evidence, never special cases.
9. **Open-core boundary.** This repo is AGPL. Never import, embed or copy code to or from `forgedock-platform`. They share only data contracts (HTTP, JSON, annotations, `forge.yaml`).

## Where a fix belongs (Pipeline Hardening Principles)

When something slips through, fix it in the earliest layer that would have stopped it, then prove it on the bench:

| Layer | Use for |
|---|---|
| 1. The issue and its history | wrong or missing context going in: improve what the register compiles into the prompt |
| 2. Verification | it shipped and the outcome didn't move: strengthen the independent check, not the builder's tests |
| 3. Deterministic fact | anything a script can detect exactly (paths, states, check results) |
| 4. Model judgment | anything that needs reasoning: routing, scope, what "verified" means for this issue |
| 5. More process (a phase, a pass, an agent) | last resort; justified by a bench delta |

Never put a reasoning problem in a grep, and never put a grep-able fact in a prompt.

## Runtime map

| Path | Role | Status |
|---|---|---|
| `bin/lean/*` | lean engine: lanes, contract, conformance, merge (dossier: `devdocs/modules/lean.md`) | **canonical runtime** — `forgedock run-issue` defaults to the core path |
| `bin/engine*.mjs`, `bin/runner.mjs` | engine CLI, runner spawning, leases, outcome codes | canonical |
| `scripts/*` | deterministic layer (facts, dedup, checks) | canonical |
| `scripts/replay-bench.mjs` | the bench (#6743) | canonical |
| `commands/*.md` | skill specs: interactive entrypoints and judgment prompts | specs; the lean engine does not load them |
| `commands/work-on/*` full path, `run-issue --path full` | multi-phase prose pipeline | **legacy** (opt-in only) |
| `packages/protocol/` | FORGE annotation library (MIT) | canonical |
| `devdocs/` | module dossiers and decisions | must match this map |

## Changing ForgeDock

1. Read this file, then `devdocs/index.yaml` → the dossier for the module you're touching.
2. A behaviour change updates its dossier or a decision record in the same PR (`scripts/check-devdocs-freshness.sh`).
3. State which of the four responsibilities or which scorecard metric the change serves, and the bench delta.
4. Prefer deleting and simplifying over adding.

## Anti-goals

- Merged as a proxy for fixed.
- Tests written by the builder as the only proof.
- Arbitrary caps on context, history or diffs.
- Routing by surface features of the issue text.
- More agents, longer pipelines or extra review passes as the default fix.
- Shadow-forever modes; warnings nobody reads.
- Hidden local state that a fresh run can't rebuild from GitHub.
