# forgedock audit

**Does your agent pipeline manufacture its own work?** `forgedock audit` reads a repository's GitHub history, read-only, and measures it. It works on any GitHub repository, whether or not ForgeDock runs there: Copilot coding agent, Devin, Claude, Cursor, OpenHands, review bots, or plain human work.

```bash
npx forgedock audit --repo owner/name --since 2026-06-01
npx forgedock audit --repo owner/name --json --out audit.json
```

## What it reports

| Measure | Definition |
|---|---|
| **m**, self-generation ratio | Issues filed by review about the system's own output, per merged PR. An issue counts as self-filed if it carries a self-filing label (`review-finding`, `staging-review`, `follow-up`, `ai-review`…), links to a PR review comment, or is authored by a pure review bot. |
| **m_eff** | Only the self-filed issues that were later completed, not closed as not planned. This is the work the system actually carried out. |
| **Regime** | From the 95% interval on m_eff: **subcritical** if the upper bound is below 1, **supercritical** if the lower bound is above 1, **near-critical** otherwise. |
| **W = 1/(1−m)** | Work multiplier: expected merged changes per intended change, if every change spawns m more on average (a branching process). At m ≥ 1 the backlog grows without bound, whatever the throughput. A diagnostic, not a forecast. |
| **Origin of new issues** | Requested / self-filed / production signal (`post-deploy`, `incident`, `monitoring`…). |
| **AI review footprint** | Share of merged PRs with a GitHub review by an AI reviewer account, and how often more commits followed the first AI review. |
| **Escape signals** | Reverts, and bug issues that cite a PR merged up to `--window-days` earlier next to a causal word ("regression", "introduced by"…). Both are lower bounds: most fixes never cite their cause. |

Every measure is reported for the whole window and per calendar month.

## How it reads GitHub

- **GraphQL search only.** Windows are split until each query is under GitHub's 1,000-result search cap, so large repositories complete. No page-based REST listing.
- **Nothing is written to GitHub.**
- **Size.** A six-month audit of a repository with about 3,000 merged PRs and 3,300 issues takes a few hundred GraphQL calls.

## Who counts as an agent or reviewer

The built-in registry is in `bin/audit/registry.mjs`: coding-agent accounts, AI review bots and agent branch prefixes such as `copilot/` and `codex/`.

- **Add your own accounts** with `--agent-authors a,b` and `--reviewers a,b`.
- **General coding agents filing issues are not counted as self-filed.** They also file work a human asked for.

## Known limits

- **Agents running under a human account are invisible** unless their branch prefix gives them away, as with Codex or Claude Code over the CLI.
- **Review posted as plain comments is not counted** in the AI review footprint. Only GitHub reviews are counted, and ForgeDock's own reviewer posts comments.
- **Labels drive the origin split.** A repository that files review findings without a label or a link reads as `requested`.
- **The m interval is a day-block bootstrap.** Days in the window are resampled with replacement, so a review that files ten findings at once counts as one burst, not ten independent events. It is floored at the exact Poisson (Garwood) interval, and windows with fewer than 3 active days use Garwood alone (agent pipelines often merge in bursts, so a 12-day window can have only 6 active days). The JSON reports which one in `ci_method`. Intervals are seeded, so repeated audits of the same data agree.
- **GitHub limits are reported, never hidden.** A search window that still exceeds 1,000 results at the one-hour split floor, and PRs with more than 30 reviews or 40 commits, are counted in the report's `truncation` block and flagged with a warning line. Affected figures are lower bounds.
- **Unbounded W is explicit.** At m ≥ 1, W is `null` in JSON with `W_unbounded: true` (and `W_eff_unbounded` for m_eff), so it can't be mistaken for missing data. The text report prints ∞.
- **An unwritable `--out` path fails at once** (exit 2), before any GitHub call; the check never creates or truncates the file. If the final write fails anyway, the report is still printed and the exit code is 1.

## Background

The self-generation ratio and its critical point at m = 1 come from a 13-month study of agent-authored development. In that study, while LLM review panels filed their findings as new issues, effective m was 0.49–0.73 in each full working month: subcritical, but enough that self-filed work took 22–55% of merged PRs. Fixing findings inside the change that caused them brought filed self-work on the main codebase to m ≤ 0.04. Across 70 public repositories, AI review that stays inside pull requests produced almost no self-filed work. Measured per merged PR, m also rises when PRs get larger, so read it with PR size in mind. `forgedock audit` packages the measurement so any team can check its own repository.
