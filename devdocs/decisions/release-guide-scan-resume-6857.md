# Release guide: long-line scan skip, managed `--resume` advice (#6857)

Context: `scanText` in `bin/lean/release-guide.mjs` runs in the SessionStart hook; a minified-looking instruction file (one 450 KB line of repeated `gh pr merge `) backtracked quadratically in `RULES` (54 s). Separately, the managed snapshot Releases section pointed at `forgedock release fix`, which refuses under `release.managed`.

Choice:
- `scanText` skips lines over `MAX_LINE` (2000 chars); such lines are not prose, so no finding is lost in practice.
- `renderReleasesSection` reads `release.managed` with the same off-values as `bin/lean/release.mjs` and, in snapshot mode, says to use `forgedock release --resume <id>` instead of `release fix`. Non-managed snapshot output is unchanged.

Rejected: rewriting `RULES` regexes to be linear (larger blast radius, still unbounded on pathological input).
