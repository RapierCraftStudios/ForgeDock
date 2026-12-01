forge-stamp: issue=6376 contract=-
**Verdict**: CONFIRMED
**Confidence**: high
**Severity**: low (new capability, no regression)
**Task Type**: feature
### What Was Claimed
"Report each job's catch rate vs runner and queue minutes; propose cutting zero-catch jobs." plus a scheduled digest (`forgedock ci audit`), item 5 (value audit) of epic #6169.
### What We Found
- No `ci audit` subcommand: `ciFromCli` handles only preflight, runner-health, budget (bin/lean/ci-budget.mjs:313-319); usage string at bin/lean/ci-budget.mjs:309; dispatch `case "ci"` at bin/forgedock.mjs:4492.
- `commands/ci-audit.md` is the unrelated /ci-audit skill (stack-aware CI gap detection), not a job value report; no clash with the CLI subcommand.
- `workflowDigest` (bin/lean/ci-budget.mjs:273) and `releaseRuns` (:143) show the gh injection pattern (`deps.gh`, `defaultGh` at :250); no per-job catch-rate code anywhere.
- Scheduling precedent: bin/introspect-schedule.mjs (local timer); repo workflows in .github/workflows/ (ci.yml runs on staging push and PRs to main).
### Root Cause
Feature not yet built.
### Affected Files
bin/lean/ci-audit.mjs (new), bin/lean/ci-audit.test.mjs (new), bin/lean/ci-budget.mjs (dispatch+usage), bin/help-text.mjs, .github/workflows/ci-audit-digest.yml (new, scheduled).
### Sibling Sweep
Other epic children (#6372-#6375, #6377) are separate features. No same-defect-class siblings.
### History
No prior implementation. Epic #6169 lists it as a deliverable.
### Recommendation
Add pure `bin/lean/ci-audit.mjs`: fetch recent completed workflow runs and their jobs via gh (injected); per job name aggregate runs, runner minutes (completed_at - started_at), queue minutes (started_at - created_at), failures, and catches = failed jobs not passing on a rerun attempt (flaky excluded). Catch rate = catches/runs. Propose cut for jobs with 0 catches over >= min-runs (default 20). Options: --repo --days --min-runs --json. Zero LLM. Weekly scheduled workflow runs it into the step summary. Wire as `forgedock ci audit`.
### Related Issues
Parent #6169; siblings #6372 #6373 #6374 #6375 #6377.
### Test plan
Feature, no live-red repro. Unit tests in bin/lean/ci-audit.test.mjs with a fake gh: minutes aggregation, queue time, flaky exclusion, zero-catch proposal and min-runs threshold, --json, bad-flag usage error.
