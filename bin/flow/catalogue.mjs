// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #6721: the workflow catalogue (epic #6719): each type is a DAG of registry steps, {id, step, needs[]}. Pure data. Every entry must pass
 * validateWorkflow for its issue kind (invariants.test.mjs asserts it).
 */
const chain = (...ids) => ids.map((id, i) => ({ id, step: id, needs: i ? [ids[i - 1]] : [] }));
const n = (id, needs = [], step = id) => ({ id, step, needs });

export const CATALOGUE = Object.freeze({
  "bug-with-repro": { kind: "issue", steps: [n("worktree"), n("reproduce", ["worktree"]), n("build", ["reproduce"]), n("verify", ["build"]), n("freeze-tests", ["verify"]), n("ci", ["build"]), n("merge", ["freeze-tests", "ci"])] },
  feature: { kind: "issue", steps: [n("worktree"), n("probe-spec"), n("build", ["worktree", "probe-spec"]), n("verify", ["build"]), n("freeze-tests", ["verify"]), n("ci", ["build"]), n("merge", ["freeze-tests", "ci"])] },
  refactor: { kind: "issue", steps: [n("worktree"), n("build", ["worktree"]), n("equivalence", ["build"]), n("ci", ["build"]), n("merge", ["equivalence", "ci"])] },
  "docs-config": { kind: "issue", steps: [n("worktree"), n("edit", ["worktree"]), n("lint-validate", ["edit"]), n("ci", ["edit"]), n("merge", ["lint-validate", "ci"])] },
  measurement: { kind: "issue", steps: chain("query", "report", "record-outcome") },
  "dependency-upgrade": { kind: "issue", steps: [n("worktree"), n("upgrade", ["worktree"]), n("affected-suite", ["upgrade"]), n("risk-scan", ["upgrade"]), n("ci", ["upgrade"]), n("merge", ["affected-suite", "risk-scan", "ci"])] },
  "flaky-test": { kind: "issue", steps: [n("worktree"), n("rerun", ["worktree"]), n("quarantine", ["rerun"]), n("verify", ["quarantine"]), n("ci", ["quarantine"]), n("merge", ["verify", "ci"])] },
  "epic-tracker": { kind: "tracker", steps: chain("decompose", "report") },
  environment: { kind: "issue", steps: [n("worktree"), n("dry-run", ["worktree"]), n("report", [])] }, // #6724: the env-unrunnable switch target; no build, no merge
  "deploy-infra": { kind: "issue", steps: [n("worktree"), n("dry-run", ["worktree"]), n("owner-gate", ["dry-run"]), n("deploy", ["owner-gate"]), n("report", [])] },
});

export const WORKFLOW_TYPES = Object.freeze(Object.keys(CATALOGUE));
