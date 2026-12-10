---
module: flow
glob: "bin/flow/*"
authority: recommended
token_cost: 400
last_compacted: "2026-12-08"
---

# Module Dossier: bin/flow/ (dynamic workflows, epic #6719 F1)

- **Shape**: `steps.mjs` registry (inputs, outputs, `impl` name of an existing engine step, `evidence` register artifact, effects, actor); `catalogue.mjs` ten workflow types (nine of #6721 plus `environment`, #6724) as `{kind, steps:[{id, step, needs}]}` DAGs. Pure data, no I/O, no repo-specific steps.
- **Checker**: `invariants.mjs` `validateWorkflow(wf, {issueKind})` returns `{ok, violations:[{invariant, step, message}]}`. Invariants: independent-verify, green-check-before-merge, no-build-on-tracker, owner-gate, recorded; plus structure (unknown step, cycle, unsatisfied input).
- **Logging**: `log.mjs` `flowEvent` / `flowAnnotation` for `FLOW_SELECTED`, `FLOW_SWITCH`, `FLOW_TERMINAL`; `flowAbRecord` reuses `propensityRecord`.
- **Mode**: forge.yaml `flow.mode` off|shadow|ab|on, default off (`flowMode`). Nothing in `bin/lean` imports `bin/flow` yet; wiring is #6722/#6724, so off leaves `runCore` unchanged (`log.test.mjs` guards the import).
- **Classifier (#6722, F2)**: `classify.mjs` `classifyFlowType` assigns a catalogue type and confidence: labels first (`labelType`, confidence 1, no model), else one read-only haiku call (`DEFAULT_CLASSIFIER_MODEL`); low confidence (<0.7), an unparseable reply, a type outside the catalogue or an error fall back to `fixed`, the current pipeline. `runCore` (`flow.mode` shadow|ab|on, read by `readFlowMode` in `engine-cli.mjs`) appends `FLOW_CLASSIFIED` {issue,type,confidence,source,mode} after the issue read via a dynamic import and uses it for nothing else; off never loads the module. `forgedock stats --flow-types [--agreement labels.json]` (`bin/stats/flow-types.mjs`) reports type mix and per-type outcomes (last `RUN_TERMINAL`) from local run logs.
- **Shadow exit (NORTHSTAR rule 4)**: exit metric is `agreementGate` (hand-label agreement >= 85% on 50 issues) before `ab`; the measurement is an operator step (owner: hand-label the 50 issues, run `--flow-types --agreement`).
- **Live arm (#6724, F4)**: `ab.mjs`. forge.yaml `flow.mode: ab` assigns each classified issue of a live type (`LIVE_TYPES`: epic-tracker, measurement; spike Q3) to `flow` (20%) or `fixed` by `assignArm` hashing of `flow-ab:<issue>`; every other type is `fixed`. `runCore` logs a `DECISION_LOG` (`flow_workflow`, propensity) and `FLOW_SELECTED`, and at the end `FLOW_TERMINAL` {outcome, first_pass, rounds, usd, wall_ms} for both arms. The flow arm's mid-run switches (`SWITCHES`) log `FLOW_SWITCH`: base red -> defer, env unrunnable -> `environment` (worktree, dry-run, report), tracker detected -> `epic-tracker` (decompose only). The workflow steps still run on the existing engine implementations; the arm is the measured assignment.
- **Kill switch**: `killSwitch` over finished lanes: a live type whose flow arm has >= 30 lanes and a lower merge rate or higher escape rate than its fixed arm reverts to fixed. `readFlowKilled` (engine-cli) reads the local run logs and, for escapes, the escape-linker cache, in ab mode only, and passes `flowKilled` to `runCore`.
- **Report**: `forgedock stats --experiment flow-ab` (`bin/stats/flow-ab.mjs`): per type and arm, firstPass rate, rounds, cost per merge, wall p50, escape rate; n/a below `--min-n`.
- **Exit metric (NORTHSTAR rule 4)**: ab exits to `on` when, per live type, the flow arm has >= 30 lanes and the kill switch has not fired (merge rate and escape rate not worse than fixed). Production default stays `flow.mode` off; promotion is an owner step.
