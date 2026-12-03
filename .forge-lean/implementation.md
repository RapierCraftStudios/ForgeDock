forge-stamp: issue=6494 contract=2fd6640a7030
### Approach
Pure module `bin/lean/realinfra.mjs` classifies seam deliverables and detects fake-only runtime-verb evidence by script, reusing `fakedPaths` output and sandbox `env`. Shadow: freeze advisory is logged, review failure follows conformance mode.
### Changes
- bin/lean/realinfra.mjs: classes, advisories, runtimeVerb, fakeOnlyRuntimeRows.
- bin/lean/conformance.mjs: `decide` emits E2E_UNVERIFIED kind runtime_fake_only.
- bin/lean/lean.mjs: logs freeze advisory as a decision.
- bin/lean/realinfra.test.mjs: unit tests, negatives, #39822 replay.
- devdocs/modules/lean.md: gate, shadow exit 2027-01-15.
### Acceptance Criteria Status
- R1 ✅ bin/lean/realinfra.mjs:33, lean.mjs advisory
- R2 ✅ bin/lean/conformance.mjs (decide, before scope loop)
- R3 ✅ bin/lean/realinfra.test.mjs replay describe
- R4 ✅ guidance, adapted (advisory requires sandbox env validate)
- R5 ✅ guidance, adapted (script detection, shadow)
### Verification
- V1 node --test realinfra/conformance/e2e tests: 290 pass, 0 fail. New tests fail without the fix (module absent).
- forgedock conformance check and check precheck: PASS.
### Notes
Freeze advisory is non-blocking; validateContract's result shape is unchanged. Not run: a real sandbox replay (unit fixture only).

## Precheck failure (symbol-move-ts.test.sh)
Environmental, not caused by this change: the host runs with `SYMBOL_MOVE_REQUIRE_TS_MORPH=1` but `SYMBOL_MOVE_TS_NODE_MODULES` has no ts-morph (none is installed in this worktree or globally). The diff touches only `bin/lean/*` and `devdocs/modules/lean.md`; every other spec-markers test passed. No code fix applies; left unchanged.
- Precheck `spec-markers` fails only on `symbol-move-ts.test.sh`: ts-morph is not installed on this host (SYMBOL_MOVE_REQUIRE_TS_MORPH=1 requires it). Every other script in the job passes (e.g. ci-local 342/0, symbol-move 87/0). The diff touches no symbol-move code; this is environmental, as recorded for #6471 (5349cd6df). Not fixable in code, and ts-morph is not installed here.

## Stale-sibling check
realinfra (bin/lean) flagged in 10 test files; none enumerates bin/lean modules, so recorded as not_members in result.json. No test edits.
- R1 correction: freeze now adds the V-row itself (`addRealInfraRow`, bin/lean/realinfra.mjs, called at lean.mjs after `snapContract`): a `VRI` validate that reruns the first validate command with `env: [<first configured sandbox>]`. Without a configured sandbox no runnable row exists, so only the advisory is logged. Test: realinfra.test.mjs "freeze adds a sandbox V-row". V1: 291 pass, 0 fail.
