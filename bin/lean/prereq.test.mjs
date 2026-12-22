// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// Prerequisite pull-in (#5340).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { openPrerequisites } from "./prereq.mjs";

const states = { 8: "OPEN", 9: "OPEN", 2: "OPEN", 3: "CLOSED", 4: "OPEN", 5: "OPEN", 6: "boom" };
const issueState = async (n) => { if (n === 6) throw new Error("gh down"); return states[n]; };
const issueLabels = async (n) => (n === 4 ? ["needs-human"] : n === 8 ? ["tracking"] : n === 9 ? ["epic"] : []);

describe("openPrerequisites (#5340)", () => {
  it("pulls open out-of-batch prerequisites; skips closed, in-batch, finished, parked and unreadable ones", async () => {
    const r = await openPrerequisites({ deps: [2, 3, 4, 5, 6, 7, 2], inBatch: (d) => d === 5, results: new Map([[7, {}]]), issueState, issueLabels });
    assert.deepEqual(r, { pull: [2], parked: [4] });
  });
  it("#7029: an open pull request is reported, never pulled in; an unreadable type adds nothing", async () => {
    const pulls = [];
    const pullState = async (n) => { if (n === 9) throw new Error("gh down"); return n === 20 ? "OPEN" : null; };
    const r = await openPrerequisites({ deps: [20, 9, 2], inBatch: () => false, issueState: async () => "OPEN", issueLabels: async () => [], pullState, onPull: (d) => pulls.push(d) });
    assert.deepEqual([r, pulls], [{ pull: [2], parked: [] }, [20]]);
  });
  it("without a state probe nothing is known to be open", async () => {
    assert.deepEqual(await openPrerequisites({ deps: [2], inBatch: () => false }), { pull: [], parked: [] });
  });
  it("#6658: an open tracking or epic issue is neither pulled in nor parked", async () => {
    assert.deepEqual(await openPrerequisites({ deps: [8, 9, 2], inBatch: () => false, issueState, issueLabels }), { pull: [2], parked: [] });
  });
});
