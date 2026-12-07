---
status: fresh
anchor: bin/lean/ci-precheck.mjs
created: 2026-12-07
---

# Precheck: environment gaps and base-red CI jobs never cost a builder round (#6565)

Status: accepted.

## Decision
52% of ForgeDock lanes spent a precheck builder round on CI jobs that fail only because ci-local does not run a setup step (`pip install libcst`) or the sandbox cannot. Deterministic, LLM-free changes:

- `scripts/ci-local/run.mjs` emits `CI_LOCAL_SETUP_GAP: <job> | <step> | <command>` for a failed job with noop install steps when the failing tail is empty or names a missing module/command.
- `ciPrecheckOutcome` (`bin/lean/ci-precheck.mjs`) classifies rc 1 plus that line, with no other failure evidence, as `unrunnable` (`env.setup_step: <step>`).
- `lean.mjs` runs each remaining failed CI row once on the merge base; red there it is `CI_PRECHECK_BASE_RED`, a decision record, no fix round. Env-signature base output keeps the failure the lane's.
- The precheck fix prompt forbids committing environmental-failure notes.

## Consequences
Expected delta: precheck builder rounds on env-only failures drop to 0; one extra ci-local run on base per failing CI row. Pre-installing workflow packages in the lane image is separate work.
