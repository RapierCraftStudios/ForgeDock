# 6414: FORGE:ORIGIN provenance stamp on every created issue

- Every issue the pipeline or `scripts/issue-create.sh` creates ends with `<!-- FORGE:ORIGIN {"v":1,"by":"human|session|pipeline","phase":..,"parent":..,"run":..} -->`, built by `bin/lean/origin-stamp.mjs` (`stampBody`, `originMarker`, `parseOrigin`).
- `by`: `pipeline` when FORGE_RUN or FORGE_PHASE is set (pipeline code always passes its phase); `session` under an agent CLI session id; `human` otherwise. Unstamped issues (created outside ForgeDock) stay on the label fallback.
- `stats --origin` (`bin/stats/origin.mjs`) reads the stamp first and reports `label_fallback`, the count that had no stamp. The `session` bucket is new in `ORIGINS`.
- Guard: `bin/lean/origin-stamp.test.mjs` fails when a non-test `bin/**/*.mjs` file has more `"issue", "create"` calls than `stampBody(` uses. Agent prompts in `commands/*.md` are not covered.
