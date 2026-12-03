---
status: fresh
anchor: bin/lean/stagingred.mjs
created: 2026-12-03
---

# Lane-merged breakage on staging: invariants, consumers, red push CI, cancelled jobs (#6482)

Status: accepted.

## Decision
Lane PRs merge into staging with PR CI off (#6150), so suite-wide breakage first showed at release preflight. Four deterministic, LLM-free changes:

- `bin/lean/ci-precheck.mjs` splits a required job's repo-wide lint steps (`bash scripts/check-*.sh`) into their own first precheck command, so a timed-out test step cannot hide a lint failure. `scripts/ci-local/scoping.mjs` always selects a test marked `forge:suite-invariant` (the repo's forge.yaml is gitignored, so `verify.invariants` cannot ship the set); the marker is on `help-text` and `command-visibility`.
- `scoping.mjs` bounds the transitive walk past the first hop (>600 files) instead of widening to the full command, so direct importers' tests stay selected. A direct fan-out past 600 still widens.
- `bin/lean/stagingred.mjs` (called from the dispatcher through `bin/engine-cli.mjs`, at most once a minute) attributes a red staging head to the first red after the last green and files one `staging-red` issue linking the merging PR. Expected delta m: at most 1 self-filed issue per red sha, 3 per batch. No admission hold is added (the existing base.red hold is unchanged).
- `ci audit` and the staging-health gate read the annotation of a job cancelled with 0 steps and report it as such.

## Consequences
The `staging-red-issue-open-over-1d` post-deploy check tracks the "refusals drop to 0" criterion over the next releases.
