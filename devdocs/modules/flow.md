---
module: flow
glob: "bin/flow/*"
authority: recommended
token_cost: 400
last_compacted: "2026-12-08"
---

# Module Dossier: bin/flow/ (dynamic workflows, epic #6719 F1)

- **Shape**: `steps.mjs` registry (inputs, outputs, `impl` name of an existing engine step, `evidence` register artifact, effects, actor); `catalogue.mjs` nine workflow types as `{kind, steps:[{id, step, needs}]}` DAGs. Pure data, no I/O, no repo-specific steps.
- **Checker**: `invariants.mjs` `validateWorkflow(wf, {issueKind})` returns `{ok, violations:[{invariant, step, message}]}`. Invariants: independent-verify, green-check-before-merge, no-build-on-tracker, owner-gate, recorded; plus structure (unknown step, cycle, unsatisfied input).
- **Logging**: `log.mjs` `flowEvent` / `flowAnnotation` for `FLOW_SELECTED`, `FLOW_SWITCH`, `FLOW_TERMINAL`; `flowAbRecord` reuses `propensityRecord`.
- **Mode**: forge.yaml `flow.mode` off|shadow|ab|on, default off (`flowMode`). Nothing in `bin/lean` imports `bin/flow` yet; wiring is #6722/#6724, so off leaves `runCore` unchanged (`log.test.mjs` guards the import).
