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
- **Classifier (#6722, F2)**: `classify.mjs` `classifyFlowType` assigns a catalogue type and confidence: labels first (`labelType`, confidence 1, no model), else one read-only haiku call (`DEFAULT_CLASSIFIER_MODEL`); low confidence (<0.7), an unparseable reply, a type outside the catalogue or an error fall back to `fixed`, the current pipeline. `runCore` (`flow.mode` shadow|ab|on, read by `readFlowMode` in `engine-cli.mjs`) appends `FLOW_CLASSIFIED` {issue,type,confidence,source,mode} after the issue read via a dynamic import and uses it for nothing else; off never loads the module. `forgedock stats --flow-types [--agreement labels.json]` (`bin/stats/flow-types.mjs`) reports type mix and per-type outcomes (last `RUN_TERMINAL`) from local run logs.
- **Shadow exit (NORTHSTAR rule 4)**: exit metric is `agreementGate` (hand-label agreement >= 85% on 50 issues) before `ab`; the measurement is an operator step (owner: hand-label the 50 issues, run `--flow-types --agreement`).
