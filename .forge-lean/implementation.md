forge-stamp: issue=6376 contract=9d97e507438b
### Approach
New pure module aggregates per-job outcomes from Actions runs; flaky failures (later attempt passed) are not catches; zero-catch jobs with enough runs are proposed for cut. Wired as `forgedock ci audit`; weekly workflow writes it to the step summary.
### Changes
- bin/lean/ci-audit.mjs: aggregation, proposal, formatting, CLI.
- bin/lean/ci-audit.test.mjs: tests with a fake gh.
- bin/lean/ci-budget.mjs: `audit` dispatch and usage.
- bin/help-text.mjs: help line.
- .github/workflows/ci-audit-digest.yml: weekly + dispatch, read-only, concurrency, timeout, FORGE:CI_BUDGET annotation.
### Acceptance Criteria Status
- R1 ✅ bin/lean/ci-audit.mjs:25 (catch rate, runner and queue minutes), digest workflow
- R2 ✅ bin/lean/ci-audit.mjs:37 proposeCuts
### Verification
- V1 node --test ci-audit, ci-budget, help-text tests: pass (33). New tests fail without the module (import error).
- conformance check: PASS.
### Notes
No formatter configured in the repo. The workflow has no `paths` filter because it is schedule/dispatch only.

## Precheck failure: ci-local.test.sh timing (spec-markers job)
Two timing assertions (queue-wait recording, "queued behind holder >= 500ms") failed under host load. The script is not touched by this branch; run alone it passes 327/0, and the V1 command passes 42/0. No code change needed; treated as host-load flake.

## Precheck failure: symbol-move.test.sh requires libcst (spec-markers job)
`symbol-move.test.sh` runs with SYMBOL_MOVE_REQUIRE_LIBCST=1 and failed "libcst required but not available" (10 passed, 1 failed). `python3 -c "import libcst"` raises ModuleNotFoundError on this host. The branch does not touch symbol-move or any Python/script; every other step in the job passed. Host dependency gap, no code change; installing packages on the shared host is out of scope.

## Stale-list follow-up
The ten flagged tests do not enumerate bin/lean modules or ci-* siblings; recorded as not_members in result.json. No test edits.
