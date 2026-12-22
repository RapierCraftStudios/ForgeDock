// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #7029: a pull request reported as a dependency never becomes a lane.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { orchestrate } from "./orchestrate.mjs";
import { pullStateOf } from "./merge-refusal.mjs";

const OPEN_DEP = (...ns) => ({ terminalReason: "dependency-open", dependencies: ns, detail: `depends on #${ns[0]} which is still open` });
const MERGED = { terminalReason: "merged", pr: 9 };

/** Issue 10's first run reports `deps`; `pulls` maps a PR number to its state (or an Error), read live. */
const batch = async ({ issues = [10], deps = [20], pulls, script = {}, extra = {} }) => {
  const ran = [], updates = [], decisions = [], clock = { t: 1_000_000 };
  const rows = await orchestrate({ issues, parallel: 1, pollMs: 1000, readBody: async () => "", trusted: () => true, now: () => clock.t,
    sleep: async (ms) => { clock.t += Math.max(1, Number(ms) || 0); }, issueState: async () => "OPEN", issueLabels: async () => [], dispatchCheck: async () => null,
    pullState: async (n) => { const s = pulls[n] ?? null; if (s instanceof Error) throw s; return s; },
    runOne: async (n) => { ran.push(n); clock.t += 1000; const l = script[n] ?? (n === 10 ? [OPEN_DEP(...deps), MERGED] : [MERGED]); return l[Math.min(ran.filter((x) => x === n).length, l.length) - 1]; },
    onUpdate: (r) => updates.push(r), decide: (d) => decisions.push(d), ...extra });
  return { ran, updates, decisions, row: Object.fromEntries(rows.map((r) => [r.issue, r])) };
};

describe("#7029 a pull request is not a dependency issue", () => {
  it("an open PR gets no lane; the dependent waits and says why", async () => {
    const r = await batch({ pulls: { 20: "OPEN" } });
    assert.deepEqual(r.ran, [10]);
    assert.equal(r.row[20], undefined);
    assert.deepEqual([r.row[10].outcome, r.row[10].detail], ["skipped", "dependency #20 is a pull request that has not merged"]);
    assert.ok(r.decisions.some((d) => d.issue === 10 && /#20 not queued: a pull request/.test(d.what)));
  });
  it("the dependent runs again once the PR merges, still without a lane on the PR", async () => {
    const pulls = { 20: "OPEN" };
    const r = await batch({ issues: [10, 11], pulls, script: { 11: [MERGED] }, extra: { onUpdate: (u) => { if (u.issue === 10 && u.outcome === "skipped") pulls[20] = "MERGED"; } } });
    assert.deepEqual(r.ran.filter((n) => n !== 11), [10, 10]);
    assert.equal(r.row[10].outcome, "merged");
  });
  it("a PR closed without merging does not count as satisfied", async () => {
    const pulls = { 20: "OPEN" };
    const r = await batch({ pulls, extra: { onUpdate: (u) => { if (u.issue === 10 && u.outcome === "skipped") pulls[20] = "CLOSED"; } } });
    assert.deepEqual([r.ran, r.row[10].outcome], [[10], "skipped"]);
  });
  it("an issue dependency next to a PR is still pulled in", async () => {
    const r = await batch({ deps: [20, 21], pulls: { 20: "OPEN" } });
    assert.deepEqual(r.ran, [10, 21, 10]);
  });
  it("an unreadable type adds nothing and is looked at again", async () => {
    const r = await batch({ pulls: { 20: new Error("gh down") } });
    assert.deepEqual(r.ran, [10, 10]);
    assert.equal(r.row[20], undefined);
  });
  it("--add of a PR is refused by name; an issue added with it joins", async () => {
    const r = await batch({ issues: [10], pulls: { 20: "OPEN" }, script: { 10: [MERGED] }, extra: { getAdded: () => [20, 21] } });
    assert.deepEqual(r.ran.sort(), [10, 21]);
    assert.equal(r.decisions.filter((d) => /#20 not added: it is a pull request/.test(d.what)).length, 1);
  });
  it("an added issue is not lost to a failed read, and a number that stays unreadable is reported and ends the wait", async () => {
    let reads = 0;
    const add = (pullState) => batch({ issues: [10], pulls: {}, script: { 10: [MERGED] }, extra: { getAdded: () => [21], pullState } });
    assert.deepEqual((await add(async (n) => { if (n === 21 && ++reads <= 3) throw new Error("HTTP 502"); return null; })).ran, [10, 21]);
    const r = await add(async () => { throw new Error("HTTP 502"); });
    assert.deepEqual([r.ran, r.decisions.filter((d) => /#21 not added yet/.test(d.what)).length], [[10], 1]);
  });
  it("the probe tells a PR from an issue and throws on an empty read", async () => {
    const read = (v) => pullStateOf({ repo: "o/r", n: 5, gh: async () => JSON.stringify(v) });
    assert.equal(await read({ url: "https://github.com/o/r/issues/5", state: "OPEN" }), null);
    assert.equal(await read({ url: "https://github.com/o/r/pull/5", state: "MERGED" }), "MERGED");
    await assert.rejects(read({}));
  });
});
