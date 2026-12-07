# 6529: pre-filter in the sandbox's first stage, batched blocked-label poll

- **Remote lanes** run the pre-filter in `runCore` (bin/lean/lean.mjs, before the admit probe) through the `prefilter` seam that `run-issue` builds when `--placement remote`; the dispatcher skips it (`sandboxPrefilter` in bin/lean/orchestrate.mjs `start`). Local lanes keep the dispatcher pre-filter.
- `sandboxVerdict` (bin/lean/prefilter.mjs) mirrors the dispatcher's branches: closed -> invalid, design/northstar parks -> needs-human, other parks -> deferred `prefilter.parked` (retry 1 h; the parked sweep owns post-deploy follow-ups).
- **Blocked-label poll** (`refreshBlocked`) is one GraphQL batch via gh-reader (`withLabel`, bin/lean/poll-batch.mjs); a failed batch falls back to `gh issue list`.
- Not done: gh-budget, issuewatch and issuewatch-verify spawns are unchanged.
