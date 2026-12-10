// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { labelType, classifyFlowType, parseClassification, agreementGate, FALLBACK_TYPE } from "./classify.mjs";

const reply = (type, confidence) => async () => ({ text: "```json\n" + JSON.stringify({ type, confidence }) + "\n```" });

describe("flow classifier (#6722)", () => {
  it("labels take precedence and never call the model", async () => {
    let calls = 0;
    const c = await classifyFlowType({ issue: { number: 1 }, labels: [{ name: "enhancement" }], runner: async () => { calls++; return {}; } });
    assert.deepEqual(c, { type: "feature", confidence: 1, source: "label" });
    assert.equal(calls, 0);
  });
  it("uses the model for gaps", async () => {
    const c = await classifyFlowType({ issue: { number: 2, title: "t" }, labels: [{ name: "area:x" }], runner: reply("flaky-test", 0.9) });
    assert.deepEqual(c, { type: "flaky-test", confidence: 0.9, source: "model" });
  });
  it("low confidence, unknown type, junk and errors fall back to the current pipeline", async () => {
    for (const runner of [reply("feature", 0.3), reply("not-a-type", 0.99), async () => ({ text: "hm" }), async () => { throw new Error("x"); }, undefined]) {
      assert.equal((await classifyFlowType({ issue: { number: 3 }, labels: [], runner })).type, FALLBACK_TYPE);
    }
  });
  it("negative examples: unrelated labels do not match a type", () => {
    for (const l of ["area:billing", "good first issue", "type: question", "debugging", ""]) assert.equal(labelType([l]), null);
    assert.equal(parseClassification('{"type":"feature","confidence":2}'), null);
  });
  it("agreement gate needs 50 pairs and >= 85%", () => {
    const mk = (n, bad) => Array.from({ length: n }, (_, i) => ({ predicted: "feature", actual: i < bad ? "refactor" : "feature" }));
    assert.equal(agreementGate(mk(50, 7)).ok, true);
    assert.equal(agreementGate(mk(50, 8)).ok, false);
    assert.equal(agreementGate(mk(10, 0)).ok, false);
  });
});
