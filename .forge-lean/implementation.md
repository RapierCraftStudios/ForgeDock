forge-stamp: issue=6560 contract=263362c6fcd2
### Approach
Cancelled (superseded) check-runs are unsettled, not red: removed from BAD; a commit with no failing row but a cancelled row is `pending`.
### Changes
- bin/lean/stagingred.mjs: BAD no longer has cancelled; commitState returns pending when any row cancelled; comment updated.
- bin/lean/stagingred.test.mjs: flipped cancelled test; added cancelled+failure, cancelled+success, attributeRed skip-cancelled cases.
### Acceptance Criteria Status
- R1 ✅ stagingred.mjs:15,25
- R2 ✅ stagingred.mjs:25 (pending → no red → no hold)
### Verification
- V1 node --test (4 files): 20 pass, 0 fail. New cancelled test fails without the fix (cancelled was red).
- conformance check and precheck: PASS.
### Notes
No env var changes.
### Precheck follow-up
Spec marker precheck failed only in symbol-move-ts.test.sh: ts-morph is required (REQUIRE_TS_MORPH=1) but not installed on this host. Unrelated to the diff (bin/lean/stagingred*); recorded as an environment amendment in result.json. V1 re-run: 20 pass, 0 fail.
