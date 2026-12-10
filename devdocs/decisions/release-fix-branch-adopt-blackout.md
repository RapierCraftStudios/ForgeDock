---
status: fresh
anchor: bin/lean/release-snapshot.mjs
created: 2026-12-10
---

# Release-branch fixes, forward-port, `release adopt` and the merge blackout (epic #6828 follow-up, #6899)

Status: accepted. Owner request, 2026-12-10. Extends rolling staging (#6829, #6830) for repos where every merge to the default branch deploys.

## Decision
- `release.fix_branch: release` (snapshot mode; default `staging` keeps #6830): a red release CI (still red after its one rerun) is fixed by a lane run with `--lane release/<id> --lane-override`. The lane's worktree comes from the release branch, its PR targets `release/<id>`, and the lane reviews and merges it (`FORGE_RELEASE_FIX_LANE` keeps the merge hold off). `recordReleasePr` then records the merge as a `release-pr` pick (`{sha, orig: PR head, pr, merge}`); `checkChain` accepts it only as the recorded merge commit on the previous pick (or a squash with that one parent), so head = cut + recorded picks still holds. Rounds repeat until CI is green (`releaseRoundStop`): a round whose new head fails exactly the checks it was given stops the job (no progress), and a fuse stops it at 5 rounds (`ci.fix.max_rounds` overrides). Staging is never frozen.
- Forward-port (`forwardPorts`): every `release-pr` pick is applied (merge-tree against the previous pick) onto the current staging tip as one commit on `forward-port/<branch>-pr<N>`, opened as a PR into staging with auto-merge requested. A change that does not apply cleanly becomes a `release-forward-port` issue plus a comment on the release PR. It runs right after each record and again at promotion, and is idempotent through `state.forwardPorts`. It never blocks the release.
- `forgedock release adopt <PR>` (#6899): `deriveRecord` walks the first-parent chain of an open `release/*` -> default PR: the first commit on staging is the snapshot, and every commit above it must carry a `cherry picked from commit` trailer whose source is a staging commit and whose tree is the clean pick (`checkChain` exact). The tool writes the `FORGE:RELEASE` marker into the PR body and a run state with `preflight` and `release-pr` done, then resumes from `ci-green`. Any other commit refuses with the reason.
- `release.merge_blackout` (`"HH:MM-HH:MM <zone>"`, list or comma-separated): an automatic promotion merge inside a window waits until the window ends (`io.sleep`), then the promotion step re-runs from the top (gate, chain, head re-read) and merges with `--match-head-commit`. Both promotion paths apply it, and a managed train landing inside a window stops. An invalid spec never throws from the config read (every command reads it) and never opens the window: it is kept as `mergeBlackoutError` and the merge refuses. `verifyRelease` additionally confirms on GitHub that every `release-pr` pick is the merge commit of a PR merged into the release branch (the record comes from an editable PR body).
- In a repo without `release.managed`, ci-green no longer waits on `forge/release-gate`: the verdict there is GATE_PASS plus `forge/deploy-gate`.

## Why safe
Every release head is still exactly cut + recorded picks; a `release-pr` pick names the PR whose merge commit it is and was verified merged into the release branch before it was recorded. The forward-port never touches the release branch. The blackout only delays a merge, and the delayed merge re-verifies everything at the head it merges.
