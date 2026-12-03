forge-stamp: issue=6495 contract=bc0b81d9edf9
### Approach
Deterministic checks only. Out-of-band rows need a run `artifact`; acceptance/benchmark/outcome issues with a deferred outcome row close partial (Refs, awaiting-measurement, epic transfer) and skip rollup filing.
### Changes
- bin/lean/conformance.mjs: `hasArtifact` in decide/review/checkCompleteness/skeleton; `outcomePurpose`, `outcomeRows`; `closePlan` takes `labels` and returns held `outcome-purpose` with transfer rows; `pendingTracking(contract, meta)` excludes outcome rows.
- bin/lean/lean.mjs: passes labels, skips rollup filing, Refs decision text, `awaiting-measurement` label.
- bin/lean/prompts.mjs: `artifact` in result schema and review rubric (budgets kept).
- devdocs/modules/lean.md, devdocs/decisions/6495-outcome-purpose-close.md: docs.
- bin/lean/conformance.test.mjs (3 new 6495 tests, fixtures updated), bin/lean/lean.test.mjs (#4404 fixture artifact).
### Acceptance Criteria Status
- R1 ✅ conformance.mjs decide (~1168), review path, checkCompleteness
- R2 ✅ conformance.mjs closePlan outcome branch; lean.mjs closesIssue
- R3 ✅ pendingTracking meta arg + lean.mjs transferToEpic block
- R4-R6 guidance, followed via R1-R3
### Verification
- V1 `node --test --test-name-pattern='6495' bin/lean/conformance.test.mjs`: pass (3); new tests fail on base (outcomePurpose import and behaviour absent).
- V2 conformance + acceptance tests: 293 pass. lean.test.mjs: 874 pass.
- `forgedock conformance check`: PASS. precheck: 1 CI job (full suite) too slow to run here, left to CI.
### Notes
Title heuristic is deliberately narrow (OUTCOME_PURPOSE_RE); the >1/3 share rule stays #6332's (min 2 deferrals). Result rows gain `artifact`. No formatter script exists in the repo.
- precheck `gha:check-commands:spec-markers`: only failure is `scripts/symbol-move-ts.test.sh` ("ts-morph required but SYMBOL_MOVE_TS_NODE_MODULES has no ts-morph"). Environmental: the CI workflow installs ts-morph into $RUNNER_TEMP/tsm first (.github/workflows/check-commands.yml:487); this branch changes no scripts/ files, and every other test in that step passed. Not caused by this change; browsers/installs are barred on this host.

- Precheck: the spec-markers CI job fails locally only at scripts/symbol-move-ts.test.sh:70 because ts-morph is not installed in this worktree (environment, not this diff); left to CI.

- Fixed stale sibling list: conformance.test.mjs (#6332 builderOutcomeDeferral test) now imports and asserts outcomeRows.
