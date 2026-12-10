// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { flowMode, flowEvent, flowAnnotation, flowAbRecord, FLOW_EVENTS } from "./index.mjs";
import { parse } from "../../packages/protocol/src/parse.js";

describe("flow logging (#6721)", () => {
  it("builds the three run-log events", () => {
    assert.equal(flowEvent("FLOW_CLASSIFIED", { issue: 1, type: "feature", confidence: 1, source: "label", mode: "shadow" }).event, "FLOW_CLASSIFIED");
    assert.throws(() => flowEvent("FLOW_CLASSIFIED", { issue: 1, type: "feature" }), /missing/);
    assert.deepEqual(flowEvent("FLOW_SELECTED", { issue: 1, workflow: "feature", mode: "shadow" }), { event: "FLOW_SELECTED", issue: 1, workflow: "feature", mode: "shadow" });
    assert.equal(flowEvent("FLOW_SWITCH", { issue: 1, from: "feature", to: "env", evidence: "env unrunnable" }).event, "FLOW_SWITCH");
    assert.equal(flowEvent("FLOW_TERMINAL", { issue: 1, workflow: "feature", outcome: "merged" }).event, "FLOW_TERMINAL");
    assert.deepEqual(FLOW_EVENTS, ["FLOW_SELECTED", "FLOW_SWITCH", "FLOW_TERMINAL", "FLOW_CLASSIFIED"]);
  });
  it("rejects an unknown event or a missing field", () => {
    assert.throws(() => flowEvent("FLOW_OTHER", {}), /unknown/);
    assert.throws(() => flowEvent("FLOW_SWITCH", { issue: 1, from: "a" }), /missing to, evidence/);
  });
  it("annotation round-trips through the protocol parser", () => {
    const text = flowAnnotation("FLOW_TERMINAL", { issue: 7, workflow: "refactor", outcome: "merged" });
    const [a] = parse(text);
    assert.equal(a.type, "FLOW_TERMINAL");
    assert.equal(JSON.stringify(a).includes("refactor"), true);
  });
  it("flowMode is off unless a known mode is set", () => {
    assert.equal(flowMode(undefined), "off");
    assert.equal(flowMode({}), "off");
    assert.equal(flowMode({ flow: { mode: "maybe" } }), "off");
    for (const m of ["off", "shadow", "ab", "on"]) assert.equal(flowMode({ flow: { mode: m } }), m);
  });
  it("ab record carries the arm distribution", () => {
    const r = flowAbRecord("flow", { fixed: 0.9, flow: 0.1 });
    assert.equal(r.p, 0.1);
    assert.throws(() => flowAbRecord("flow", { fixed: 0.5, flow: 0.1 }), /sum to 1/);
  });
  it("bin/lean does not import bin/flow (flow off leaves the pipeline unchanged)", () => {
    const src = readFileSync(new URL("../lean/lean.mjs", import.meta.url), "utf8");
    assert.doesNotMatch(src, /^import .*\.\.\/flow\//m); // #6722: only a dynamic import, behind the mode check
    assert.match(src, /if \(flowMode !== "off"\)[^\n]*\n\s*try \{\n\s*const \{ classifyFlowType \} = await import\("\.\.\/flow\/classify\.mjs"\)/);
  });
});
