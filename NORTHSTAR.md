# ForgeDock North Star

> Always loaded (via `CLAUDE.md` / `AGENTS.md`). CI caps it at 8 KB. If something here conflicts with a command spec or AGENTS.md, this file wins. Fix the other file. Review it at every minor release.

## What ForgeDock is

ForgeDock measures and governs agent software work, and ships a lean lane that obeys its own rules.

- **`forgedock audit`** is the product surface. It is read-only, works on any GitHub repo and any agent, and reports the self-generation ratio m, cost per accepted change and escape signals.
- **`forgedock run-issue` / `orchestrate`** is the proof. It turns issues into merged PRs under these rules, with all state on GitHub.

**For:** teams of 2–10 merging ≥30 agent PRs a week who can't say what their agents cost or cause.
**Runtime:** built for Claude Code; OpenCode parity is partial; not model-independent. Results are dated to a model and harness version and are not claimed to transfer.

## What "good" means

Tiers are ordered. A lower tier never buys a win by breaking a higher one. Stars, lane count, agent count and PR volume are not metrics.

| Tier | Metric | Bar (next 12 months) |
|---|---|---|
| 0 Guardrail | m: self-filed issues per merged PR, 28-day, with a 95% interval | upper bound < 1 always; m ≤ 0.3 on our own repos |
| 0 Guardrail | Escape signals: reverts and causally cited bug issues per 100 merges | no detected rise; reported as a lower bound, never as "equivalent quality" |
| 1 | USD per accepted change at list prices, price-table date stated, tokens alongside | falling |
| 1 | In-PR fix rounds per merged issue | flat or falling, so m is never lowered by hiding work in the PR |
| 2 | Human touches per issue (`needs-human`, manual fixes after merge) | falling |
| 3 | Adoption: external repos audited, teams self-onboarded in under a day, paying pilots | 2027-03-01: ≥3 of 5 pilots self-onboard, ≥2 pay |

## Non-negotiables

1. **Stay subcritical.** Work per intended change is 1/(1−m), and at m ≥ 1 the backlog grows without bound. A defect in a PR's own diff is fixed in that PR, never filed. Any path that lets an agent file work (a reviewer, sweep, release panel, signal source, `autopilot`, `signal-planner`) states its expected Δm and ships with a cap. If m's 95% upper bound reaches 1, self-filing halts and queues for human triage.
2. **Every claim is recountable.** Every number in the README, docs, paper or sales material ships with the command that reproduces it from public GitHub history or committed telemetry. If it can't be recounted, it isn't published.
3. **Provenance on every artifact.** Each agent-authored PR, issue and annotation records run, model, harness and ForgeDock version, tokens and USD. Self-filed work is labelled as such when it is created.
4. **Honest evidence.** Report intervals, not points. Say "near-critical" unless the interval clears 1. Observational eras get no causal or equivalence language without a randomised result.
5. **Deterministic first.** Facts (paths, edges, sizes, labels, states, diffs) come from scripts and structured data. The LLM is used only for judgment. Review asks specific, falsifiable questions, never a generic pass.
6. **Cut waste before adding checks.** A new check must cost no LLM calls, or remove more cost than it adds and show its Δm. "Add an agent" is the last resort.
7. **GitHub is the register.** All state lives in issues, PRs, labels and FORGE annotations, so any run resumes from GitHub alone and any outside party can audit it. Local files are rebuildable caches. `forgedock audit` stays read-only and install-free.
8. **Gates must mean something.** A gate that almost always fires, or never fires, is a bug. Shadow mode has a written exit date, or it is removed.
9. **Never lose work.** Nothing destroys uncommitted work or a running agent's directory without first saving it and stopping the agent.
10. **Use the target repo's own truth.** Its toolchain, lint, boundary config, docs and CI are authoritative. ForgeDock runs them and doesn't reimplement them.
11. **Specs stay small.** Procedure goes into scripts. Specs hold only judgment and routing, within a size budget.
12. **Humans decide** product direction, spend, credentials, customer-facing actions and releases. Agents escalate these and never decide them.
13. **Open-core boundary.** This repo is AGPL. Never import, embed or copy code to or from the private commercial platform. The two share only data contracts.

## Where a fix belongs (Pipeline Hardening Principles)

Put the fix in the **earliest, cheapest** layer that would have stopped the defect:

| Layer | Use for | Cost |
|---|---|---|
| 1. Issue spec / plan rule | wrong instructions going in | zero, at write time |
| 2. Builder rule | simple, memorable "don't do X" | zero |
| 3. Deterministic check (script, quality gate) | anything a script can detect exactly | ~zero, milliseconds |
| 4. Domain detection | which judgment to call, decided from facts | ~zero |
| 5. Review prompt line | judgment that needs a fact in front of it | one line in an existing call |
| 6. New agent | judgment no existing call can cover | expensive: justify with Δm, USD and escapes |

Never put a reasoning problem in a grep, and never put a grep-able pattern in a prompt.

## Runtime map

| Path | Role | Status |
|---|---|---|
| `bin/audit/*` | `forgedock audit`: read-only m, origin, AI-review and escape metrics for any repo (`docs/AUDIT.md`) | **canonical**, read-only |
| `bin/lean/*` | lean engine: lanes, contract, conformance, merge, release (dossier: `devdocs/modules/lean.md`) | **canonical runtime**; `run-issue` defaults to the core path |
| `bin/engine*.mjs`, `bin/runner.mjs` | engine CLI, runner spawning, leases, outcome codes | canonical |
| `scripts/*` | deterministic layer (routing, dedup, checks, regenerable repo caches) | canonical |
| `commands/*.md` | skill specs: interactive entrypoints and judgment prompts. Lanes don't load them; the release review does (`commands/review-pr-staging.md`) | specs |
| `commands/work-on/*` full path, `run-issue --path full` | multi-phase prose pipeline | **legacy** (opt-in only) |
| `packages/protocol/` | FORGE annotation library (MIT) | canonical |
| `devdocs/` | module dossiers and decisions | must match this map |

## Changing ForgeDock

1. Read this file, then `devdocs/index.yaml` → the dossier for the module you're touching.
2. A behaviour change in `bin/lean/` or `scripts/` updates its dossier, this map or a decision record in the same PR (`scripts/check-devdocs-freshness.sh`; exempt with `docs-not-needed: <reason>`).
3. Non-obvious choices get a record in `devdocs/decisions/<issue>-<slug>.md`.
4. Prefer deleting over adding. Report the cost delta of the change, and Δm when it touches a filing path.

## Not now

Revisit after the 2027-03-01 checkpoint:

- **No enterprise control plane** (org-wide RBAC, SSO, policy engines, cross-org budgets).
- **No autonomous "objectives → work" layer.** Signal sources stay capped under rule 1.
- **No hosted service or SLA.** We don't run customers' agents on our infrastructure. Pools on the customer's own hardware stay in scope.
- **No model-agnostic claims or new harness ports** beyond keeping OpenCode working.
- **No memory or learned-strategy features** without a measured effect on a tier 0–2 metric.
- **No new review agents or panels**, and no competing with orchestrators on breadth.
- **No "operating system", market-size or valuation language** in the repo.

## Anti-goals

- More agents, longer prompts or extra review passes as the default fix.
- Lowering m by relabelling or suppressing filings instead of filing less.
- Shadow-forever gates, warnings nobody reads.
- Hidden local state that a fresh run can't rebuild from GitHub.
- Metrics that only ForgeDock users can compute.
- Reimplementing a target repo's tooling when it already has its own.
