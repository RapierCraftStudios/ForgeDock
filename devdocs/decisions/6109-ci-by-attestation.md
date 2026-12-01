---
status: fresh
anchor: bin/lean/ci-budget.mjs
created: 2026-12-01
---

# ADR: CI by attestation (#6109)

## Context

`ci_wait` is about a third of a lane. `ci.mode: local-attested` existed (#5278) but posted one `forgedock/ci-local` status that no branch protection reads.

## Decision

- A lane attests a required check only when `ci.mode: local-attested` and the repo set `ci.attest_required: true` (default off). Owner decision: an attestation never satisfies a required check without the opt-in; only the repo's own required-check commands are attested; release CI (staging to main) stays the full judge.
- `attestationDecision` (`bin/lean/ci-budget.mjs`) works per required context: every mapped job green locally, no #6049 parity gap (`laneGaps`, release `parity`); otherwise that context waits on real CI.
- Merged tree: the prechecked head must be the PR head and contain the current base tip (`bin/lean/lean.mjs` step 6). A sync or fix round revokes; a base that moves before the merge re-syncs and waits on remote CI.
- Each status carries commands digest, node version, lane and tree; the full record is the `CI_ATTESTED` trace event.

## Consequences

Activation (promotion of the flag on a parity-proven repo) is an owner action; scorecard #6084 judges the revert rate.
