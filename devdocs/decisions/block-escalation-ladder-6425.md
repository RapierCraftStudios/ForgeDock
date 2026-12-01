---
status: fresh
anchor: bin/lean/blockladder.mjs
created: 2026-12-01
---

# Escalation ladder for untyped builder blocks (#6425)

Status: accepted.

## Decision
An untyped builder block no longer always gets the paid same-session `block_correction` resume. `endIfBlocked` (`bin/lean/lean.mjs`) classifies it first with `classifyUntypedBlock` (`bin/lean/blockladder.mjs`), from the problem text and the existing env classifier (`envGapBlockCode`), and logs `BLOCK_ESCALATION {kind, from_tier, action, reason}`:

- `env`: the run ends at once with the matching env code (`env.tool_missing`, `env.capability_remote`, `env.validate_timeout`, `env.validate_placement`); no builder resume.
- `contract` (invalid validate command): ends as `contract.invalid_command`, the code the existing recovery re-plans; no resume.
- `capability` on the mid tier, not yet escalated: one fresh top-tier session (trigger `block_escalation`) with the problem and the diff stat; at most once per lane.
- `capability` on the top tier (or already escalated): today's single `block_correction` resume.

Typed blocks are untouched. `forgedock stats` prints `block escalations: <action> <n>` when any lane laddered.

## Consequences
Mid-tier lanes that block now start a fresh top session instead of a resume. Tests that assert the one-resume behaviour run with `builder_routing: off`.
