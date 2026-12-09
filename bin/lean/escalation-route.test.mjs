import { test } from "node:test";
import assert from "node:assert/strict";
import { routeEscalation, labelEditArgs, ROUTES } from "./escalation-route.mjs";

test("escalation-route: promotion wait routes to awaiting-promotion, no needs-human", () => {
  assert.deepEqual(routeEscalation({ promotionWait: true, code: "ci.red" }), { route: ROUTES.AWAITING_PROMOTION, label: "awaiting-promotion" });
});
test("escalation-route: base red routes to no label", () => {
  assert.deepEqual(routeEscalation({ baseRed: true }), { route: ROUTES.BASE_RED, label: null });
  assert.equal(routeEscalation({ code: "base.red" }).label, null);
});
test("escalation-route: host capability routes to host-task", () => {
  for (const code of ["env.capability_remote", "env.capability_docker", "env.tool_missing"]) assert.equal(routeEscalation({ code }).label, "host-task");
});
test("escalation-route: contract.invalid routes to re-plan until the final lane", () => {
  assert.deepEqual(routeEscalation({ code: "contract.invalid" }), { route: ROUTES.REPLAN, label: null });
  assert.equal(routeEscalation({ code: "contract.invalid", final: true }).label, "needs-human");
});
test("escalation-route: genuine human blocks and unknown codes stay needs-human", () => {
  for (const code of ["builder.blocked", "ci.red", "engine.error", null]) assert.equal(routeEscalation({ code }).label, "needs-human");
});

test("escalation-route: an approved decision on a host-code terminal is AGENT_DO, never a blocker label (#6679)", () => {
  const code = "env.capability_remote";
  assert.deepEqual(routeEscalation({ code, decisionApproved: true }), { route: ROUTES.AGENT_DO, label: null });
  assert.equal(routeEscalation({ code, decisionApproved: true, hostCapabilityMissing: true }).route, ROUTES.HOST_TASK);
  assert.equal(routeEscalation({ code }).route, ROUTES.HOST_TASK);
});

test("escalation-route: host-task and needs-human are mutually exclusive in one edit (#6679)", () => {
  assert.deepEqual(labelEditArgs("host-task"), ["--add-label", "host-task", "--remove-label", "needs-human"]);
  assert.deepEqual(labelEditArgs("needs-human"), ["--add-label", "needs-human", "--remove-label", "host-task"]);
});

test("escalation-route: env.tool_missing and env.capability_remote never yield needs-human, even on a final lane (#6683)", () => {
  for (const code of ["env.tool_missing", "env.capability_remote"]) for (const final of [false, true]) assert.equal(routeEscalation({ code, final }).route, ROUTES.HOST_TASK);
});
