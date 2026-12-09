---
status: fresh
anchor: bin/lean/release-target.mjs
created: 2026-12-09
---

# Release verification targets the release head, never the moving staging (#6831, epic #6828)

Status: accepted (slice 3 of 3).

## Context
The release test gate read `origin/<staging>` for its diff and ran clusters in whatever checkout the host had, against containers that follow staging. Any staging merge during a release changed what was verified, which was a reason to freeze staging.

## Decision
- The review step resolves a target `{sha, url, source}` for the release head before the gate runs and passes `--head <sha>` (and `--target-url <url>`) to `/test-gate`. The gate diffs and runs clusters at that sha and records `FORGE:TEST_GATE:TARGET` per cluster run.
- An optional `verify.deploy` command in `.forge/release.yaml` (default branch only: a PR cannot add one, and no command is ever taken from an issue or PR body, #6756) receives the sha and prints the candidate URL. It is a repo-owned command, not a ForgeDock deploy implementation (codebase-agnostic).
- Without a hook, a cluster that needs a running deployment (a `test_services` mapping) is reported NOT RUN, not run against staging.
- `checkTargets` (deterministic, in the release tool) fails the round on a recorded sha/URL mismatch, and on a PASS that records no target (fail closed). It runs in the release tool and not in the gate agent, which is the thing being checked.
- The hook has a stuck-process kill (60 min), not a budget; the result records the target (`verifyTarget`).

## Rejected
- Reading the sha from the PR head inside `review-staging.mjs`: the release tool already holds the sha, the hook and the gate text; one check in one place.
- Falling back to the staging environment when no hook is declared: that is the failure this removes.
- Gating on `release.mode: snapshot`: the head is the release PR head in both modes (freeze: staging HEAD), so the rule holds in both and the default flow needs no switch.
