# Staging-red counts only the staging push suite (#6888)

Context: a release PR cut at the staging head attaches its own checks (including `forge/release-gate`, which never passes on a bot-opened release PR) to the same SHA, so the staging-red reaction filed false "Staging CI went red" issues.

Decision:
- `stagingRedPass` reads the commit's check suites and counts only check runs from suites whose `head_branch` is the staging branch.
- Checks named `forge/*` are always ignored.
- If the API reports no staging-branch suite, every non-`forge/` run counts (never hide a real red).
