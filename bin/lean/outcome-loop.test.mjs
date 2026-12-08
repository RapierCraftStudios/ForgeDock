import { it } from "node:test";
import assert from "node:assert/strict";
import { readOutcomeLoop, outcomeLoopLine } from "./outcome-loop.mjs";

const at = (yaml) => readOutcomeLoop("/x", () => yaml);
it("#6645 no forge.yaml: off with all four keys", () => {
  const s = readOutcomeLoop("/x", () => { throw new Error("none"); });
  assert.equal(outcomeLoopLine(s), "outcome loop: off (prod_watch, rollouts, outcome_evidence, post_deploy)");
});
it("#6645 partial config reports on with the enabled features", () => {
  const s = at('project:\n  name: a\nrollouts:\n  files: "a.json"\npost_deploy:\n  baselines: "b.json"\n');
  assert.deepEqual(s.on, ["rollouts", "post_deploy"]);
  assert.equal(outcomeLoopLine(s), "outcome loop: on (rollouts, post_deploy)");
});
it("#6645 the line is absent when all four are configured", () => {
  assert.equal(outcomeLoopLine({ on: ["prod_watch", "rollouts", "outcome_evidence", "post_deploy"], missing: [] }), "");
});
it("#6645 unrelated forge.yaml stays off", () => {
  assert.match(outcomeLoopLine(at("engine:\n  path: core\n")), /^outcome loop: off/);
});
