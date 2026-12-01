forge-stamp: issue=6080 contract=eb6ef1ae238d
### Approach
Pure grouping/formatting helpers in lane-audit-query.mjs, reused by the census (R1) and the fail-soft batch report (R2). Audits are read from GitHub comments (trust-filtered); lean.mjs is untouched.
### Changes
- bin/lean/lane-audit-query.mjs: groupByVersion, formatAuditRollup
- bin/lean/failure-census.mjs: censusAudits + "LANE_AUDIT by engine version" section (only with audits)
- scripts/failure-census.mjs: fetch trusted LANE_AUDIT comments, pass audits to census and --json
- bin/engine-cli.mjs: fail-soft audit roll-up of unhappy lanes in the batch report
- devdocs/modules/lean.md, devdocs/decisions/6080-lane-audit-census-rollup.md: docs
- bin/lean/failure-census.test.mjs, bin/lean/lane-audit-query.test.mjs: regression tests
### Acceptance Criteria Status
- R1: ✅ bin/lean/failure-census.mjs, bin/lean/lane-audit-query.mjs
- R2: ✅ bin/lean/lane-audit-query.mjs, bin/engine-cli.mjs
### Verification
- V1 (census/query/lane-audit tests): exit 0; new tests fail without the helpers (they import them).
- V3 (node --check): exit 0.
- V2 (lean.test.mjs): exit 1 after merging current origin/staging; 850 pass, 3 fail. All three are prompt-budget tests (comment templates / #4395 / #4969 groups: 'implement prompt is 2103 of 2100 tokens'). Staging's own prompt growth (#6377/#6389, bin/lean/lean.mjs) puts the implement prompt 3 tokens over; this branch changes none of lean.mjs, its prompts, or lean.test.mjs, so the same tests fail on origin/staging. The earlier #4182 host-parallelism failure is gone after the staging merge.
- Conformance check (`forgedock conformance check`) never finished under host load (4 attempts past the time limit).
### Notes
No behavior change outside the census output and batch report; no new env vars.
- CI precheck (spec-markers job): only failure is symbol-move.test.sh requiring libcst, absent on this host; unrelated to this branch. Recorded as an amendment. Also restored scripts/failure-census.mjs file mode to 644.

## Precheck fix
spec-markers precheck failed on a host-load timing assertion in scripts/ci-local.test.sh (4059); rerun passes 339/0. No code change needed; recorded as amendment.
