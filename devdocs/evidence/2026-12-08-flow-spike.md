# Flow spike (#6720): per-type performance of the fixed pipeline

Read-only spike for epic #6719. Data: `gh issue list` on ForgeDock, AlterLab, ARTAC, issues created since 2026-10-09, open and closed.

## Limits of this run (read first)
- `gh` search returns at most 1000 issues per query. ForgeDock (1000, oldest 2026-10-27) and AlterLab (1000, oldest 2026-11-26) hit that cap, so the "60 days" window is truncated to about 6 and 2 weeks. ARTAC (188) is complete. Shares below are the most recent ~2188 issues.
- Classification used labels and title rules, not a cheap model. The 50-issue hand check (seed 6720) was one reader's pass over titles only: about 38 of 50 agreed (about 76%). Misses were mostly trackers or infra/dependency words inside `fix(...)` titles.
- `~/.forge/runs` on the spike host holds only this lane's files and `~/.forge/batches` is absent, so Q2 and Q5 cost, wall time and round counts could not be measured here. The outcome mix comes from `workflow:*` labels. Per-lane rounds, cost and wall time need the production host's `~/.forge` (host-bucket follow-up).

## Q1 type mix (n=2188)
| Type | n | Share |
|---|---|---|
| bug (with or without repro) | 976 | 44.6% |
| uncovered by rules | 433 | 19.8% |
| feature | 415 | 19.0% |
| deploy/infra/secrets | 198 | 9.0% |
| epic/tracker | 57 | 2.6% |
| measurement/investigation | 44 | 2.0% |
| dependency upgrade | 43 | 2.0% |
| flaky test | 12 | 0.5% |
| docs/config | 9 | 0.4% |
| refactor | 1 | 0.0% |

## Q2 fit per type: outcome mix (from `workflow:*` labels; "none" = never entered a lane or unlabelled)
| Type | merged | invalid | decomposed | none/other |
|---|---|---|---|---|
| bug | 718 | 75 | 4 | 179 |
| feature | 334 | 6 | 16 | 59 |
| deploy/infra/secrets | 128 | 24 | 3 | 43 |
| measurement/investigation | 36 | 2 | 0 | 6 |
| dependency upgrade | 31 | 5 | 0 | 7 |
| epic/tracker | 15 | 4 | 2 | 36 |
| uncovered | 223 | 29 | 5 | 176 |

Rounds per lane, cost per merge, wall time: not measurable here (see limits).
Observation: 15 trackers/epics carry `workflow:merged`, so trackers did reach a build lane despite the invariant (e.g. #6159 in the epic).

## Q3 worst fit (proxy: invalid + non-merged share, since rounds and cost are unavailable)
1. epic/tracker: 77% not merged, and any build is waste by definition.
2. deploy/infra/secrets: 24% invalid plus 22% none.
3. measurement/investigation and dependency upgrade: small volume, but code-pipeline gates (matrix, precheck environment) cost rounds with no bug fix.
Recommended first two workflows: **epic/tracker (decompose-only, never built)** because it is cheap and enforces an invariant, then **measurement/investigation** (query, report, tick or file, no code). Bug-with-repro stays on the current pipeline until the replay arm exists; it is the highest volume so it gives the fastest A/B later.

## Q4 catalogue completeness
19.8% fit no rule. Patterns seen in the sample: `host: tasks of batch ...` and `external: prerequisites of batch ...` register issues; `follow-up: N deferred item(s)`; release PR notices ("Release PR #N: one-round fix"); SLO/monitoring alerts (`stealth(...)` class reachability); CI/tooling issues without a `fix` prefix; ARTAC voice/recurrence reports. Proposed catalogue additions: **host-task / external-prerequisite** (no lane, owner action), **alert/SLO breach** (investigate then bug or feature), **follow-up/deferred aggregate**.

## Q5 switch signals
Counts not measurable without lane records. From labels: `workflow:invalid` 59 (ForgeDock) and 82 (AlterLab) lanes would map to "repro passes on base / not reproducible"; `needs-human` 22 and 3. Base-red and environment-unrunnable counts need `~/.forge/runs` on the production host. Cost per signal: unknown here.

## Q6 replay feasibility
`scripts/replay-bench.mjs` does not exist on `staging` (checked with `git ls-files`), and the string `fd-replay-v1` appears nowhere in the tree. Existing relatives: `scripts/bench-adversarial.mjs`, `bench-feature.mjs`, `bench-lightlane.mjs`, `bench-scorecard.mjs`, `bench-topology-cost.mjs`, and `bin/replay-timelapse.mjs` (a visualiser, not a bench). So a second arm cannot run "unchanged": the harness and the 121-PR corpus with oracle tests must be located or built first. Run cost: cannot estimate; F3 (#6723) should state it after the harness exists. This invalidates the epic's "replay comparison on fd-replay-v1" step as written; the epic should be amended to say the harness is a prerequisite.

## Q7 A/B sample time (ForgeDock rate ~167 issues/week; 20% treatment, 50 treated lanes needed)
weeks = 50 / (0.20 x share x 167)
| Type | lanes/week | weeks |
|---|---|---|
| bug | 74 | 3.4 |
| feature | 32 | 7.9 |
| deploy/infra/secrets | 15 | 17 |
| epic/tracker | 4.3 | 58 |
| measurement/investigation | 3.3 | 76 |
| dependency upgrade | 3.3 | 76 |
| flaky test | 0.8 | 300 |
Adding AlterLab roughly doubles to triples volume. Low-volume types (trackers, measurement) cannot reach 50 per arm in a reasonable time; use replay or a higher treatment share for them.

## Recommended changes
- Amend epic #6719: replay-bench is absent (Q6); add host-task, alert and follow-up types (Q4); trackers need an engine-level admission guard (Q2).
- Follow-up (host): per-type rounds, cost and wall time from the production `~/.forge/runs`.
