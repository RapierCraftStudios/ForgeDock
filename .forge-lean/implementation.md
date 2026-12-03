forge-stamp: issue=6496 contract=e2645ec3de11
### Approach
A pure module extracts CHECK-IN sets and constants; it feeds repo-facts.json, the plan prompt's preserve rule and a changed-files lane gate.
### Changes
- bin/lean/enumconstraints.mjs: extractor, literal checker, git readers, CLI.
- scripts/repo-facts.sh: `constraints` key.
- bin/lean/prompts.mjs: plan-prompt preserve rule; `enumLiteralsPrompt`.
- bin/lean/lean.mjs: `enumLiteralGate` after `execBitGate`.
- bin/lean/fixround.mjs: `enum_literals` trigger (amended in).
- tests and fixtures: enumconstraints.test.mjs, repo-facts.test.sh, lean.test.mjs, fixround.test.mjs, fixtures/enum-literals/*.
- devdocs/modules/lean.md: entry.
### Acceptance Criteria Status
- R1 ✅ bin/lean/prompts.mjs:249
- R2 ✅ bin/lean/prompts.mjs:249
- R3 ✅ bin/lean/enumconstraints.mjs (findLiteralViolations), bin/lean/lean.mjs enumLiteralGate
- R4 ✅ scripts/repo-facts.test.sh (constraints case)
- R5 ✅ bin/lean/enumconstraints.test.mjs (flags HandsTask(execution="cloud"))
### Verification
- node --test bin/lean/enumconstraints.test.mjs: pass (6); new tests fail without the module.
- bash scripts/repo-facts.test.sh: pass (27).
- testmap/context tests: pass; lean.test.mjs name-filtered: pass; execbit and fixround tests: pass.
- `conformance check` still reports R1/R2 "no test deliverable linked": the frozen contract links no test deliverable to them and amendments cannot add links. The assertion exists in lean.test.mjs (named so V4 runs it).
### Notes
Gate is off only via vcfg.enumLiterals === false (no verify.mjs parser added). Plan prompt token cap in lean.test.mjs raised 2900 to 2975.
### Precheck failure (spec-markers)
Only `scripts/symbol-move-ts.test.sh` failed: CI sets SYMBOL_MOVE_REQUIRE_TS_MORPH=1 and installs ts-morph into $RUNNER_TEMP; this host has none. That script and its subject are untouched by this branch; every other step passed. Environmental, not fixed in code.
- precheck `spec-markers`: the only failure is `symbol-move-ts.test.sh` requiring ts-morph (`SYMBOL_MOVE_REQUIRE_TS_MORPH=1`). CI installs ts-morph into `$RUNNER_TEMP/tsm` (.github/workflows/check-commands.yml:487); this host has none and installs are not allowed. Without the flag the script passes (12 passed, 0 failed). The diff touches no symbol-move or refactor file, so this is a toolchain/environment problem, not a code defect; left to CI.

## Sibling-list follow-up
Checked the 10 tests flagged for `enumconstraints`; none enumerates bin/lean modules (the sibling `execbit` is absent from all of them), so each is recorded under `not_members` in result.json. No code changes.
