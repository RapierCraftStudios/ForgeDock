---
status: fresh
anchor: bin/lean/release-cigreen.mjs
created: 2026-12-07
---

# Request-gated release CI: `ci.on_request` (#6519)

Status: accepted.

## Decision
Some hosts start release-PR CI by label (`ci:run`), and a required check without the label fails closed with "not requested". The release flow used to rerun that check, run a fix round and file `flaky-test`. `ci.on_request` in `.forge/release.yaml` (default off: no new code path runs) models it. `markReadyStep` and `coStartCi` add the label before `gh pr ready` (an already-ready PR is re-signalled by a draft flip or a rerun), so the ready event is attempt 1. `waitGreen` classifies a failing check as not requested when the PR lacks the label or its failed log carries `not_requested_marker`: no rerun, no `firstFail`, no fix round, no flake. `trigger: manual` ends the run as `awaiting-ci-request`; `forgedock release --request-ci <id>` labels, re-signals and resumes. `release cancel` removes the label. Helpers live in `release-cigreen.mjs` so no new `bin/lean` file joins the enumerating tests.
