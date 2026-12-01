forge-stamp: issue=6372 contract=810033f2537f
### Approach
Expose the lane planner's scopeCommand as a standalone `select` subcommand, plus a relative fan-out fallback.
### Changes
- scripts/ci-local/select.mjs: new select entry.
- scripts/ci-local/cli.mjs: --cmd/--cwd/--max-ratio, dispatch.
- scripts/ci-local/scoping.mjs: wideFanout.
- scripts/ci-local.sh: route select.
- scripts/ci-local.test.sh: select cases.
- devdocs/decisions/ci-select-subcommand-6372.md: decision record (amendment).
### Acceptance Criteria Status
- R1 ✅ select.mjs:11-22, scoping.mjs:336
- R2 ✅ select.mjs:21
### Verification
- bash scripts/ci-local.test.sh: 336 passed, 0 failed (the new select cases fail without the subcommand).
- conformance check: PASS.
### Notes
An earlier run hit one timing flake (case 4057, negative wait_ms); it passed on rerun. No formatter configured for these files.
### Precheck follow-up
Precheck failed only in scripts/symbol-move.test.sh: libcst missing on this host while CI sets SYMBOL_MOVE_REQUIRE_LIBCST=1. Environmental, not touched by this branch; ci-local.test.sh passed 336/0. No code change; recorded as an amendment.
