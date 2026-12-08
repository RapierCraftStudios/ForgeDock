// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #6721 (epic #6719 F1): the step registry. A step is data: the artifacts it needs and produces, the existing engine implementation it
 * reuses (a name, never a call: this module has no I/O), the register artifact that records it, and its effects. The invariant checker
 * (invariants.mjs) reads only these fields. Codebase-agnostic: no repo paths, no repo-specific steps.
 * effects: changesCode, builds, verifies (+ independent: judged by an actor other than the builder), checksGreen (asserts the required
 * checks are green), merges, deploy, secrets, spend, ownerGate (owner approval recorded).
 */
const step = (id, inputs, outputs, impl, evidence, effects = {}, actor = "engine") =>
  Object.freeze([id, Object.freeze({ id, inputs: Object.freeze(inputs), outputs: Object.freeze(outputs), impl, evidence, actor, effects: Object.freeze(effects) })]);

/** Artifacts present before any step runs. */
export const ROOT_ARTIFACTS = Object.freeze(["issue"]);

export const FLOW_STEPS = Object.freeze(Object.fromEntries([
  step("worktree", ["issue"], ["workspace"], "lean/lane+worktree", "FORGE:STATE lease comment"),
  step("reproduce", ["workspace"], ["repro"], "lean/acceptance probe on base", "probe result in FORGE:STATUS comment", {}, "verifier"),
  step("probe-spec", ["issue"], ["spec_probes"], "lean/acceptance probes from spec", "probe list in FORGE:STATUS comment"),
  step("build", ["workspace"], ["change"], "lean/implement builder session", "PR and builder FORGE:STATUS", { changesCode: true, builds: true }, "builder"),
  step("edit", ["workspace"], ["change"], "lean/implement builder session (docs, config)", "PR and builder FORGE:STATUS", {}, "builder"),
  step("verify", ["change"], ["verdict"], "lean/review read-only verifier", "review comment on the PR", { verifies: true, independent: true }, "verifier"),
  step("equivalence", ["change"], ["verdict"], "lean/precheck existing suite against base", "check result in FORGE:STATUS comment", { verifies: true, independent: true }, "verifier"),
  step("affected-suite", ["change"], ["verdict"], "lean/affected-tests", "check result in FORGE:STATUS comment", { verifies: true, independent: true }, "verifier"),
  step("lint-validate", ["change"], ["lint"], "lean/precheck lint and validate", "check result in FORGE:STATUS comment"),
  step("freeze-tests", ["verdict"], ["tests"], "lean/conformance earned tests", "test files in the PR"),
  step("risk-scan", ["change"], ["risk"], "lean/changelog risk scan", "risk note in the PR"),
  step("ci", ["change"], ["checks"], "lean/ci required checks", "check runs on the PR", { checksGreen: true }),
  step("merge", ["change"], ["merged"], "lean/merge", "merge commit and PR state", { merges: true }),
  step("query", ["issue"], ["query_result"], "read-only log and data query", "query output in the issue comment"),
  step("report", ["issue"], ["report"], "lean/report", "report comment on the issue"),
  step("record-outcome", ["report"], ["recorded"], "tick the item or file the follow-up", "issue state and checklist"),
  step("decompose", ["issue"], ["children"], "lean/autochildren decomposition", "child issues linked to the parent"),
  step("rerun", ["workspace"], ["rerun_result"], "rerun the test N times", "run counts in FORGE:STATUS comment"),
  step("quarantine", ["rerun_result"], ["change"], "quarantine or fix the flaky test", "PR and builder FORGE:STATUS", { changesCode: true }, "builder"),
  step("upgrade", ["workspace"], ["change"], "dependency bump by the repo's package manager", "PR and builder FORGE:STATUS", { changesCode: true }, "builder"),
  step("dry-run", ["workspace"], ["plan"], "dry run and diff of the change", "plan output in the issue comment"),
  step("owner-gate", ["plan"], ["approval"], "owner approval on the register", "owner approval comment", { ownerGate: true }),
  step("deploy", ["approval"], ["deployed"], "repo's own deploy command", "deploy record on the register", { deploy: true }),
]));
