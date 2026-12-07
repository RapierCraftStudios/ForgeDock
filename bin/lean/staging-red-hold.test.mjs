// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { stagingRedHold, exempt } from "./staging-red-hold.mjs";

const tracker = (rows) => { const calls = []; return { calls, gh: async (a) => { calls.push(a); return JSON.stringify(rows); } }; };

describe("#6525 stagingRedHold", () => {
  it("an open tracker holds and names its URL; the lookup is the documented gh call", async () => {
    const t = tracker([{ number: 43145, url: "https://x/issues/43145" }]);
    const r = await stagingRedHold({ gh: t.gh, repo: "o/r", label: "staging-red" });
    assert.equal(r.held, true);
    assert.match(r.reason, /https:\/\/x\/issues\/43145/);
    assert.deepEqual(t.calls[0], ["issue", "list", "--repo", "o/r", "--label", "staging-red", "--state", "open", "--json", "number,url", "--limit", "1"]);
  });
  it("no open tracker resumes", async () => {
    assert.equal((await stagingRedHold({ gh: tracker([]).gh, repo: "o/r", label: "staging-red" })).held, false);
  });
  it("the fixes-staging-red label or a #tracker body reference exempts", async () => {
    const t = tracker([{ number: 7, url: "u" }]);
    assert.equal((await stagingRedHold({ gh: t.gh, repo: "o/r", label: "staging-red", prLabels: [{ name: "fixes-staging-red" }] })).held, false);
    assert.equal((await stagingRedHold({ gh: t.gh, repo: "o/r", label: "staging-red", prBody: "Fixes #7 jobs" })).held, false);
  });
  it("negative: #70, 7 and other labels do not exempt", () => {
    assert.equal(exempt({ number: 7, prBody: "see #70 and issue 7 and o/r#7x", prLabels: [{ name: "bug" }] }), false);
  });
  it("a gh error fails open with a warning", async () => {
    const r = await stagingRedHold({ gh: async () => { throw new Error("boom"); }, repo: "o/r", label: "staging-red" });
    assert.equal(r.held, false);
    assert.match(r.warning, /boom/);
    assert.equal((await stagingRedHold({ gh: async () => "not json", repo: "o/r", label: "staging-red" })).held, false);
  });
  it("off when the label is unset: no gh call", async () => {
    const t = tracker([{ number: 1, url: "u" }]);
    assert.equal((await stagingRedHold({ gh: t.gh, repo: "o/r", label: null })).held, false);
    assert.equal(t.calls.length, 0);
  });
});
