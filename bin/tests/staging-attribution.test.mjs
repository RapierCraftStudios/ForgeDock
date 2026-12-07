// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { attributeAlerts, alertKey, renderIssue, filedKeys } from "../staging-attribution.mjs";

const al = (rule, path, line, sha, state = "open") => ({ state, rule: { id: rule }, first_commit_sha: sha, most_recent_instance: { location: { path, start_line: line }, commit_sha: sha }, html_url: "u" });
const pr = (sha) => ({ c1: 6562, c2: 6570 })[sha] ?? null;

describe("staging attribution (#6604)", () => {
  it("attributes a staging-only alert to its introducing PR", () => {
    const g = attributeAlerts({ stagingAlerts: [al("js/x", "a.js", 3, "c1")], mainAlerts: [], prOfCommit: pr });
    assert.equal(g.length, 1); assert.equal(g[0].pr, 6562);
  });
  it("skips alerts already on main, closed alerts and already filed ones", () => {
    const a = al("js/x", "a.js", 3, "c1");
    assert.deepEqual(attributeAlerts({ stagingAlerts: [a], mainAlerts: [al("js/x", "a.js", 3, "m")], prOfCommit: pr }), []);
    assert.deepEqual(attributeAlerts({ stagingAlerts: [al("js/x", "a.js", 3, "c1", "fixed")], mainAlerts: [], prOfCommit: pr }), []);
    assert.deepEqual(attributeAlerts({ stagingAlerts: [a], mainAlerts: [], prOfCommit: pr, filed: [alertKey(a)] }), []);
  });
  it("groups by PR and keeps unknown commits in one unattributed group", () => {
    const g = attributeAlerts({ stagingAlerts: [al("r", "a", 1, "c1"), al("r", "b", 1, "c1"), al("r", "c", 1, "c2"), al("r", "d", 1, "zz")], mainAlerts: [], prOfCommit: pr });
    assert.deepEqual(g.map((x) => [x.pr, x.alerts.length]).sort(), [[6562, 2], [6570, 1], [null, 1]].sort());
  });
  it("a throwing lookup leaves the alert unattributed, never dropped", () => {
    const g = attributeAlerts({ stagingAlerts: [al("r", "a", 1, "c1")], mainAlerts: [], prOfCommit: () => { throw new Error("boom"); } });
    assert.equal(g[0].pr, null);
  });
  it("issue body carries dedup markers that filedKeys reads back", () => {
    const [g] = attributeAlerts({ stagingAlerts: [al("js/x", "a.js", 3, "c1")], mainAlerts: [], prOfCommit: pr });
    const { title, body } = renderIssue(g);
    assert.match(title, /PR #6562/);
    assert.deepEqual(filedKeys([body]), [g.alerts[0].key]);
  });
});
