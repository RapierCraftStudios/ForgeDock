# 6558: pre-PR checks include the tests that import a changed file

Lanes merge into staging without CI (#6150), so a test importing a changed module first ran after the merge (four staging regressions, fixed in #6557).

Decision: `bin/lean/affected-tests.mjs` runs testengine's import-graph selection (`selectTests`) over the lane's changed files and appends the result to the learned commands of the existing precheck round (`pickChecks` in `bin/lean/lean.mjs`, and `forgedock check precheck` in `bin/engine-cli.mjs`). The round's budget, per-command timeout, deferral and builder fix round therefore apply unchanged.

- Ranked by import distance, then by fewest imports, capped at 40 files (`lean.precheck.affected_max`; 0 disables), chunked 20 per command.
- Mode "all" (lockfile, config, unmapped file) adds nothing and is left to CI; a repo whose `scripts.test` names no known runner gets no JS commands.
- Fails open: any error means no extra commands.
- Known limit: a hub module (e.g. `engine-skew.mjs`) has more than 40 importers within distance 2, so far importers are left to CI.
