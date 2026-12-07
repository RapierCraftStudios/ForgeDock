---
status: fresh
anchor: bin/lean/staging-red-hold.mjs
created: 2026-12-07
---

# Hold lane admission and merges into staging while the staging-red tracker is open (#6525)

Status: accepted.

## Decision
When forge.yaml `branches.staging_red_label` is set, an open issue with that label means staging is red. Lane PRs into staging are then not admitted (orchestrate `isReady`) and not merged (lean.mjs merge gate, which polls every 30 s like the release-CI hold and ends `ci-pending` after `ciMaxMinutes`). A PR labelled `fixes-staging-red` or referencing the tracker number is exempt. A lookup error fails open with a warning; the tracker is never closed by the engine; merges resume when no open issue has the label. Unset = off.

## Why
`--pause` lets running lanes merge and expires silently; on 2026-12-06 about 30 lane PRs merged onto a red staging. GitHub is the state register, so the check is a deterministic label lookup (no LLM), reusing the `releaseMergeHold` loop shape (`lean.mjs`).

## Consequences
`parseForgeYaml` drops a bare empty value, so enabling the default label needs `staging_red_label: true`. Release PR merges and `--hold`/`--pause` semantics are unchanged.
