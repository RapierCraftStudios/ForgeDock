---
status: fresh
anchor: bin/lean/release-preflight.mjs
created: 2026-12-09
---

# findGreenCut walks first-parent staging commits only (#6847)

Status: accepted. Follow-up to the pinned cut in 6829 (release review of #6842, BUG-2).

## Decision
- `commitsSinceRelease` follows `parents[0]` from the staging tip, newest first. Commits reachable only through a merge's second parent (PR-branch commits) are never cut candidates: cutting there would pin a tree staging never had.
- A feature commit on a pre-sync base no longer stops the walk.
- Default flow (staging HEAD green) is unchanged; only the `findGreenCut` fallback is affected.

See `6829-rolling-staging-pinned-cut.md` for the surrounding design.
