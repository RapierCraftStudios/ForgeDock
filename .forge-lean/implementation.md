forge-stamp: issue=6656 contract=4ec0134a12e4
### Approach
Record a justified non-member as a `FORGE:NONMEMBER` issue annotation, keep a cache rebuilt from those comments (pattern of guards.mjs), and have the detector skip matches and report them. Expiry is evaluated at detection time, so the cache stays a pure function of the annotations.
### Changes
- bin/lean/nonmembers.mjs (new): marker, pattern (style + last word), rule signature, matchEntry, buildDecisions, collect/cache/load, settleNonMembers.
- bin/lean/enumerating.mjs: missingEntries takes `excluded`/`audit`, skips matches, lapses entries on rule change or hand-listing; output shape unchanged.
- bin/lean/lean.mjs: step 3d wiring (load cache, pass to detector, settle after the gate).
- bin/lean/effects.mjs: io.nonMembers {load, save}.
- Tests: nonmembers.test.mjs, enumerating.test.mjs, lean.test.mjs. Docs: devdocs/modules/lean.md.
### Acceptance Criteria Status
- R1 ✅ nonmembers.mjs:38,92; lean.mjs:3614
- R2 ✅ nonmembers.test.mjs:56
- R3 ✅ nonmembers.mjs:62,80
- R4 ✅ nonmembers.mjs:26,31
- R5 ✅ enumerating.mjs:241
- R6 ✅ enumerating.mjs:234
- R7 ✅ nonmembers.mjs:26
- R8 ✅ nonmembers.test.mjs:16,41
- R9 ✅ lean.test.mjs:8215
### Verification
- nonmembers + enumerating tests: 16 pass. lean.test.mjs -k enumerating|non-member|6656: 30 pass. batch/checks/conformance/guardgate/ledger/guards/mechfix: 511 pass; context/execution/fixround/ci-budget: 210 pass.
- New tests fail without the fix (nonmembers.mjs absent; detector ignores `excluded`).
- check CLI, conformance check, precheck: PASS.
### Notes
No new flag or env var. Cache at ~/.forge/nonmembers/<repo>.json (6h freshness). Fail-open throughout.

## Fix: duplicate export
Renamed nonmembers.mjs `renderDecision` to `renderNonMember` (collided with decisions.mjs); test updated. The ten flagged "enumerating tests" lists do not enumerate lean modules or exports, so they were left unchanged.
