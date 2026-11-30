# 6339: repo-level owner tracker and post-deploy rollup for deferred follow-ups

- Decision: forge.yaml `orchestrate.owner_tracker` and `orchestrate.postdeploy_rollup` name the issues that receive deferred items. `scripts/file-deferred-followups.sh` reads them as `FORGE_OWNER_TRACKER` / `FORGE_POSTDEPLOY_ROLLUP` (read by `readOrchestrateTargets` in `bin/engine-cli.mjs`, forwarded by `bin/lean/lean.mjs` and `bin/lean/effects.mjs`).
- External, ops and host items go to the owner tracker, post-deploy and verify-now items to the rollup, under `### #<parent>` headings, deduplicated on normalized text.
- A declared issue that is not open, trusted and an issue is a failed lookup (exit 3): never a per-batch fallback.
- Unset keys keep the per-batch `FORGE:EXTERNAL_BATCH` / `FORGE:HOST_BATCH` aggregates.
- Not decided here: classifying items as already done or API-doable before filing.
