<!-- SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios -->
<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->

# Releases: the ForgeDock release guide

ForgeDock owns the release workflow. Every agent session in a ForgeDock-managed repo gets a short "Releases" section from the SessionStart hook and must follow this guide, not release folklore written in the repo's own `CLAUDE.md`, `AGENTS.md` or workflow docs. The settings are in [CONFIG.md](CONFIG.md#release-optional); this page is the procedure.

## The rules

1. **`forgedock release` is the only entrypoint.** It runs `branches.staging` -> a release PR -> `branches.default` as one resumable job (with `release.mode: snapshot` the release PR head is a pinned `release/<id>` branch). Never run promotion steps by hand: no `git merge staging` into the default branch, no hand-made release PR, no hand `gh pr merge` of a release PR, no hand edits to a release PR or its branch. Releases are started by the operator; an agent in a session does not start one unless asked.
2. **Rolling staging.** With `release.mode: snapshot`, lanes and batches keep merging into staging for the whole release. The release is a branch; everything that happens to the release happens on that branch. Never pause or freeze batches, lanes or merges "for a release". (The default `release.mode: freeze` is the older flow: the tool itself holds batches at K=1 while it runs. Even then you never pause anything yourself.)
3. **Cut from the last green staging commit** (`release.mode: snapshot`; in the default `freeze` mode the release PR head is staging HEAD). The tool picks the newest staging commit whose required checks are all green and that contains the previous release's version sync. Staging HEAD does not have to be green.
4. **The release branch is pinned** (`release.mode: snapshot`). It never receives staging commits. Its head moves only by the release's own commits: a CI fix round, a recorded cherry-pick of a blocker fix, or the one `main-sync` merge of a p0 that landed on the default branch.
5. **CI first, then one review.** The open-finding gate runs first, then `ci-green`, then one review pass on the green head.
6. **Findings are filed, blockers stop the release.** Blocking findings (CONFIRMED critical or high) are filed as issues. Non-blocking findings are only filed. Nothing the review finds is fixed by hand inside the release PR.
7. **Blockers are fixed on staging.** Fix the blocker with a normal PR into staging. In `release.mode: snapshot`, then run `forgedock release fix <release id> --pr <N>`; the tool cherry-picks exactly that commit onto the pinned release branch and one delta review covers only the pick. The release is not cut again and staging does not wait. With `release.fix_branch: release`, a red release CI is fixed on the release branch itself: the fix lane branches from `release/<id>`, its reviewed PR merges into `release/<id>`, CI reruns until green, and every merged release fix is forward-ported to staging as a PR (or filed as a `release-forward-port` issue when it does not apply cleanly). A release PR opened by hand is taken over with `forgedock release adopt <PR>`. In the default `freeze` mode `release fix` refuses: a blocker closes the release PR, and the operator starts a fresh `forgedock release` after the fix has merged.
8. **Merge only on GATE_PASS.** The release PR is merged only after the gate passes (`FORGE:GATE_PASS` and `forge/deploy-gate` success, or the managed `forge/release-gate` check), with `--match-head-commit` on the verified head. Who merges is `release.promotion`:
   - `auto`: the tool merges the release PR itself on GATE_PASS.
   - `owner`: the tool stops at GATE_PASS and asks the owner to merge; no agent merges it, not even with `--merge`.
   - `release.merge_blackout` (e.g. `"07:15-09:15 Asia/Kolkata"`): no automatic merge inside a window; the tool holds the merge and merges after the window ends.
   - unset (default, today's behaviour): the tool stops at GATE_PASS and prints the merge command unless `--merge` or `release.auto_merge: true` is given.
9. **Verification targets the release head**, never the moving staging environment (`verify.deploy` in `.forge/release.yaml` supplies a release-candidate deployment when a cluster needs one).
10. **After publish** the tool confirms the publish run, waits for the artifact check, opens the `chore/sync-version-X` PR into staging and merges it itself, then runs the deploy stages. If it stops as blocked, `forgedock release --resume <id>` continues; do not do these steps by hand.

## What goes wrong, and the fix

| Folklore | Why it is wrong | Do this |
|---|---|---|
| "Freeze staging during a release" | With `release.mode: snapshot` the release branch is pinned; staging cannot change the bundle. | Set `release.mode: snapshot` and keep merging; in `freeze` mode the tool holds batches itself. |
| "Pause the batches until the release is out" | Nothing in a release needs idle lanes. | Leave batches running. |
| "A blocker means cut a fresh release" | The next release grows while you wait. | Snapshot mode: fix on staging, `forgedock release fix`. Freeze mode: fix on staging, then a fresh `forgedock release`. |
| "Merge staging into main yourself" | Skips the cut, the gate and the record (`FORGE:RELEASE`). | `forgedock release`. |
| "Never merge to main" (as a blanket rule) | The tool merges on GATE_PASS when `release.promotion` allows it. | Follow `release.promotion`. |

## Checks and pointers

- `forgedock doctor` warns when a repo instruction file (`CLAUDE.md`, `.claude/CLAUDE.md`, `AGENTS.md`, `devdocs/WORKFLOW.md`, `docs/WORKFLOW.md`, `WORKFLOW.md`, `.github/copilot-instructions.md`, and files they `@`-import) carries its own release or promotion procedure. It names `file:line` and suggests a pointer to this guide. It is a warning only; ForgeDock never edits the repo. The SessionStart block repeats it as one line.
- The skills `/review-pr-staging`, `/deploy-info` and `/orchestrate` point here instead of restating these rules.
- Full settings, rolling staging details and the contract: [CONFIG.md `release`](CONFIG.md#release-optional).
