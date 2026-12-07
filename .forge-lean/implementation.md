forge-stamp: issue=6525 contract=3175c7439ffe
### Approach
Deterministic `stagingRedHold` module, used by the lean merge gate (30 s poll like the release hold) and the orchestrate admission hold.
### Changes
- bin/lean/staging-red-hold.mjs: lookup, exemptions, fail-open
- bin/lean/lane.mjs: `stagingRedLabel` in readBranches
- bin/lean/lean.mjs: merge.staging_red gate
- bin/lean/orchestrate.mjs, bin/engine-cli.mjs: admission hold + wiring
- docs/CONFIG.md, devdocs/modules/lean.md, devdocs/decisions/6525-staging-red-merge-hold.md
- tests: staging-red-hold, staging-red-resume, orchestrate-stagingred, lane, lean
### Acceptance Criteria Status
R1-R9 ✅ (see result.json)
### Verification
V1 and V2 pass; full lean.test.mjs 879 pass; eslint clean on changed files.
### Notes
Set `staging_red_label: true` for the default label (parseForgeYaml drops a bare empty value). Unset = off.


Precheck note: spec-markers failure is environmental (ts-morph missing on host, symbol-move-ts.test.sh); no scripts/ files changed by this branch.

## Sibling-enumeration check
staging-red-hold is not a member of any of the 10 flagged test lists (recorded in result.json not_members).
