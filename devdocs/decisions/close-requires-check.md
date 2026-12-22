# close_requires_check: "in the live release" is not "verified"

Context: the live reconcile (#5704) closes a `workflow:merged` issue that names no check as soon as its commit is live. On AlterLab two passes on 2026-12-21/22 closed 20 issues that way, and people had to reopen 10 of them (design: RapierCraftStudios/AlterLab#45395).

Serves NORTHSTAR responsibility 4 (close on outcome). No bench delta: this is post-merge, makes no model call and is off by default.

Decisions:
- Opt-in `deploy.close_requires_check` (`.forge/release.yaml` on the default branch, or forge.yaml). Off: behaviour is unchanged. A value that is neither absent nor `false` counts as on.
- With it on, only a named check passing in the same pass closes an issue. No check: `workflow:merged-unverified` plus one `FORGE:MERGED_UNVERIFIED <fix>` comment, left open. `FORGE:VERIFIED` notes from ungated passes are not proof.
- `workflow:merged` is kept next to `workflow:merged-unverified`. Selectors (`reconcile.mjs isMergedOpen`, `SKIP_LABELS`) skip by `workflow:merged`; swapping it out would put a live issue back into a batch.
- New marks are capped per pass like closes, on a separate count, so a backlog of unverified issues never delays a verified close.
- Failed, windowed, missing-check, tracked and held issues behave as before.

Not covered here (AlterLab#45395 follow-ups): the tests-only/docs-only exemption, a passing check closing a held issue, swapping labels on a failed check, and the merge-time warning for a PR without a check.
