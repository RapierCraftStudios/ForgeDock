---
status: fresh
anchor: bin/lean/lane-digest.mjs
created: 2026-11-30
---

# Observability gaps: lane digest, recall index, IMPLEMENTATION refresh, watch alert cap, trust_authors (#6338)

Status: accepted.

- **Lane digest.** `bin/lean/lane-digest.mjs` writes `<runs>/<owner>__<repo>__<n>.digest.json` at every lane finish (outcome, cost, stages, base-sync, anomalies, files). Transcripts stay in the sandbox; the digest is what introspection can read on the host. Best effort, no LLM.
- **Recall index.** `recallStatus` (context.mjs) tries one bounded `build-knowledge-index.mjs --full-rebuild --no-mirror` when the default index is missing; on failure the pack still reports it missing.
- **IMPLEMENTATION after base sync.** The posted note is re-rendered (`upsertStage`) after each base sync so its file list is not the pre-sync diff.
- **Watch down alert.** `watchLiveness` caps the dead limit at 29 min; the existing 60 s watchdog (`alertDeadWatches`) then alerts within 30 min.
- **trust_authors.** A watch may list bot logins (e.g. `github-actions[bot]`) whose issues it claims. Default empty; other bots stay skipped (AUTH-1).
- Not done here: `fd_metrics.py` lives outside this repo.
