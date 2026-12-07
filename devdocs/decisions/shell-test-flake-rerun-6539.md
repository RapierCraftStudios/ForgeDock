---
status: fresh
anchor: bin/lean/envgap.mjs
created: 2026-12-07
---

# Shell test failures get the #6094 flake rerun (#6539)

Status: accepted.

## Decision
1.79 first-pass fell mainly on `precheck` rework (60 of 75 rework attempts). CI-derived prechecks run shell suites (`scripts/ci-local.test.sh`, timing asserts that fail under host load), but `failureOutsideDiff` only recognised JS, Python, Go and Java test names, so the flake rerun never fired and each failure cost a builder round. `TEST_BASENAME_RES` in `bin/lean/envgap.mjs` now also matches `*.test.sh`, `*.spec.sh` and `*.bats`. The metric (`firstPassOf`) is unchanged: it was measured correctly. Non-test scripts such as `build.sh` stay unmatched.
