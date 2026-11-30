forge-stamp: issue=6339 contract=933b745b1081
### Approach
forge.yaml `orchestrate.owner_tracker` / `orchestrate.postdeploy_rollup` are read by the engine and passed as env to the follow-up script, which treats a declared issue as the aggregate (append, never create).
### Changes
- scripts/file-deferred-followups.sh: FORGE_OWNER_TRACKER / FORGE_POSTDEPLOY_ROLLUP; `find_aggregate` returns the declared open trusted issue, else exit 3.
- bin/engine-cli.mjs: `readOrchestrateTargets`, spread into both run-option sites.
- bin/lean/lean.mjs, bin/lean/effects.mjs: forward options to env.
- docs/CONFIG.md: keys and routing.
- scripts/file-deferred-followups.test.sh, bin/lean/lean.test.mjs: tests.
### Acceptance Criteria Status
- R1 ✅ file-deferred-followups.sh:181-200 (no create when declared)
- R2 ✅ bin/engine-cli.mjs readOrchestrateTargets
- R3 ✅ existing dedup + `### #parent` headings reused; classification buckets unchanged
- R4 ✅ declared tracker never falls back to create (exit 3)
- R5/R6 guidance, R7 deferred (done/API-doable classification)
### Verification
- bash scripts/file-deferred-followups.test.sh: 81 pass (new cases fail without the fix: the old script creates per-batch issues)
- node --test bin/lean/lean.test.mjs: 845 pass
- bash scripts/postdeploy-rollup-link.test.sh: 7 pass; issuewatch.test.mjs: 65 pass
- check and conformance check: PASS
### Notes
New env vars FORGE_OWNER_TRACKER, FORGE_POSTDEPLOY_ROLLUP. Unset = unchanged behavior.
### Amendment (conformance.omission on R3)
R3's classification half is delivered by the existing class routing (post-deploy -> rollup; external/ops/host -> owner tracker; checked or duplicate items skipped by `rollup_missing`). Evidence-based "already done"/API-doable detection is R7, deferred per contract. Recorded as amend-requirement R3 in result.json; no code change.
