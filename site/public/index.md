# ForgeDock: file issues, ship merged PRs

ForgeDock is the open-source delivery engine for Claude Code. Every GitHub issue becomes a lane that validates, plans, builds, reviews, passes CI and merges, and every step is written back to GitHub.

- Version __FD_VERSION__, AGPL-3.0, by RapierCraft Studios
- Try it: `npx forgedock demo`
- Docs: https://docs.forgedock.io/ · Source: https://github.com/RapierCraftStudios/ForgeDock
- Agents: see https://forgedock.io/AGENTS.md and https://forgedock.io/forgedock.json

## Bad issues get closed at the door

You write the issue. ForgeDock checks it against the repo before anyone writes code. Already fixed, duplicated or invalid issues are closed with the evidence attached.

Example: issue #952 ("feat: Publish FORGE Annotation Protocol as a formal specification") was opened 2026-06-22 03:52 and closed as invalid at 04:27, 35 minutes later, with 0 lines of code written: the work had shipped weeks earlier. https://github.com/RapierCraftStudios/ForgeDock/issues/952

## One lane per issue, five at a time

`forgedock orchestrate` reads each issue's `Depends on #N` lines, keeps K lanes busy and recovers red CI, merge conflicts and engine errors on its own. It only asks you about product, spend, credentials and releases.

Each lane passes the stations validate → plan → build → review → ci → merge into the main line. A review finding sends the lane into a narrow fix round.

## The plan is frozen before any code is written

The builder proposes requirements and the engine freezes them as a contract. Then one builder session works in an isolated worktree, checking itself with your repo's own commands.

Example: the builder contract on issue #5913, frozen as `b1f6d1e6c78f` (https://github.com/RapierCraftStudios/ForgeDock/issues/5913):

| Id | Requirement | Disposition |
| --- | --- | --- |
| R1 | Phase-trail preflight recognises the lean-lane trail | deliver |
| R2 | `--owner-requested` lands a reviewed PR, every other gate intact | deliver |
| R3 | A lane that fixes its own base-red is not deferred on it | deliver |
| P1 | Classic phase-trail requirements stay unchanged | preserve |
| V1 | `bash scripts/verify-phase-trail.test.sh` | validate |

## The reviewer is never the builder

A separate reviewer reads the diff against the contract and hunts regressions. Fix rounds run in a fresh, narrow session. Before a release, a panel of domain reviewers has to post a gate marker.

Defects caught before release, each fixed by a lane and re-verified:

- HIGH #4465: Conflict resolution silently dropped a lane's edits, then skipped tests (filed 07:42, fixed 07:58)
- HIGH #4468: The acceptance probe could run a command quoted in a bot-authored issue (filed 07:43, fixed 08:08)
- MED #4470: The findings gate passed when every GitHub read failed (filed 07:43, fixed 08:02)

## Merged, with receipts

__FD_MERGED_TOTAL__ pull requests merged in ForgeDock's own repository as of __FD_ASOF__; __FD_MERGED_BOTS__ of them were opened by ForgeDock's own bots. __FD_MONTH_COUNT_RAW__ PRs merged in __FD_MONTH_LONG__, __FD_RELEASES_RAW__ releases shipped, median issue → merged 2 h 19 min (October 2026).

Recount: `gh api search/issues -f q="repo:RapierCraftStudios/ForgeDock is:pr is:merged" --jq .total_count`

## Load a repo. Pull the lever.

Requires Node 18+, an authenticated `gh` and Claude Code.

```bash
npm install -g forgedock      # I. the CLI and the durable engine
forgedock                     # II. checks gh and Claude Code, writes forge.yaml for review
forgedock run-issue 42        # III. one issue, start to merge
```

No repo yet? `npx forgedock demo` runs the pipeline on a throwaway repo.

Runs on your own Claude Code account and resells no compute. AGPL-3.0 core, with a commercial license for companies: https://github.com/RapierCraftStudios/ForgeDock/blob/main/COMMERCIAL-LICENSE.md

## Questions people ask before installing

### What is ForgeDock?

ForgeDock is an open-source delivery engine for Claude Code. It turns GitHub issues into reviewed, tested, merged pull requests: each issue gets a lane that validates it, freezes a plan as a contract, builds in an isolated worktree, passes a separate review and CI, then merges. Every step is recorded on the issue.

### What do I need to run it?

Claude Code (a subscription or an `ANTHROPIC_API_KEY`), the GitHub CLI authenticated with `gh auth login`, and Node.js 18 or newer. Install with `npm install -g forgedock`, or try it on a throwaway repo with `npx forgedock demo`.

### What does it cost?

The core is open source under AGPL-3.0. ForgeDock runs on your own Claude account and resells no compute, so the only cost is your model usage. `forgedock stats --efficiency` reports cost per merged PR. A commercial license is available for proprietary use.

### Which tools and forges does it support?

GitHub only, for issues, pull requests, labels and Actions. The runtime is Claude Code; OpenCode is supported with documented parity limits.

### What does it decide on its own, and what does it ask me?

It recovers mechanical failures itself: red CI, merge conflicts, engine errors. Product direction, spend, credentials, customer-facing actions and releases are always escalated to a person, never decided by an agent.

### What happens when a lane fails?

It ends with a typed outcome such as `ci.red`, `base.conflict`, `budget.exceeded` or `needs-human`. Mechanical outcomes are retried automatically; the rest wait for a person with the evidence attached.

### Is it safe to point at my main branch?

Lanes merge into a staging branch. Staging is promoted to your default branch only after a staging review by a panel of domain reviewers posts a gate marker that CI checks.
