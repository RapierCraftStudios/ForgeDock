// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #5978: standing orders: selector join/leave, re-admission policy, env.* join, breaker auto-reset, staging-lane close, coverage.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { orchestrate } from "./orchestrate.mjs";
import { freezeKind, operatorCommands, readmitDue, backoffMs, humanCode, environmentalDetail, closesManually, needsDecisionDigest, diffSelection, reopenedMembers, parseSelected, selectArgs, DEFER_CAP_MS, HELD_COOLDOWN_MS } from "./reconcile.mjs";
import { decideAutoReset } from "./clear-breaker.mjs";
import { coverage } from "./batch.mjs";
import { makeReconcile } from "../engine-cli.mjs";

const harness = ({ script = {}, issues = [], reconcile, extra = {} }) => {
  let t = 1_000_000;
  const calls = [], decisions = [], updates = [];
  return orchestrate({ issues, parallel: 2, readBody: async () => "", now: () => t, pollMs: 1000, reconcile, select: reconcile ? "no:milestone" : null,
    sleep: async (ms) => { t += Math.max(1, Number(ms) || 0); },
    runOne: async (n) => { calls.push(n); t += 1000; const l = script[n] ?? [{ terminalReason: "merged", pr: 1 }]; return l[Math.min(calls.filter((c) => c === n).length - 1, l.length - 1)]; },
    decide: (d) => decisions.push(d), onUpdate: (r) => updates.push(r), ...extra }).then((rows) => ({ rows, calls, decisions, updates }));
};

const seeded = (results, more = {}) => ({ load: () => ({ v: 1, order: Object.keys(results).map(Number), pending: [], results, ...more }), save: () => {}, log: () => {} });

describe("selector reconcile (R2, R13)", () => {
  it("a new matching issue joins within one interval, no operator command; a standing order ends only by stop", async () => {
    let polls = 0;
    const ac = new AbortController();
    const list = async () => { polls++; if (polls >= 4) ac.abort(); return polls === 1 ? [{ number: 1 }] : [{ number: 1 }, { number: 2 }]; };
    const r = await harness({ issues: [], reconcile: { everyMs: 5000, list }, extra: { signal: ac.signal } });
    assert.deepEqual(r.calls.sort(), [1, 2]);
    assert.ok(r.rows.every((x) => x.outcome === "merged"));
  });
  it("diffSelection joins matches and leaves closed pending issues, never running ones", () => {
    const d = diffSelection({ open: [{ number: 5 }, { number: 6 }], members: [5, 7, 8], pending: [7], running: new Set([8]), results: new Map() });
    assert.deepEqual(d, { join: [6], leave: [7] });
  });
  it("6763 reopenedMembers lists open matches with a merged row and no workflow:merged label", () => {
    const results = new Map([[1, { outcome: "merged" }], [2, { outcome: "merged" }], [3, { outcome: "merged" }], [4, { outcome: "merged" }], [5, { outcome: "needs-human" }], [6, { outcome: "merged" }]]);
    const open = [{ number: 1, labels: [] }, { number: 2, labels: ["workflow:merged"] }, { number: 3, labels: [] }, { number: 4, labels: ["human:credentials"] }, { number: 5, labels: [] }, { number: 6, labels: [] }, { number: 7, labels: [] }];
    assert.deepEqual(reopenedMembers({ open, results, running: new Set([3]), pending: [6], closed: new Set([1, 2, 3, 4, 6]) }), [1]);
    assert.deepEqual(reopenedMembers({ open, results, running: new Set(), pending: [], closed: new Set() }), [], "a merge whose issue never left the open list is not a reopen");
  });
  it("#6022 only a member the selector matched can leave: env.* issues, children, --add and argv members stay pending", () => {
    const d = diffSelection({ open: [{ number: 5 }], members: [5, 7, 9], pending: [7, 9], running: new Set(), results: new Map(), matched: new Set([5, 7]) });
    assert.deepEqual(d, { join: [], leave: [7] });
  });
  it("#6029 a selector-matched member closed during a resume's downtime leaves; unmatched pending members still run", async () => {
    const saves = [];
    const store = { load: () => ({ v: 1, order: [7, 9], pending: [7, 9], results: {}, selMatched: [7] }), save: (s) => saves.push(s), log: () => {} };
    const ac = new AbortController();
    let polls = 0;
    const r = await harness({ issues: [], reconcile: { everyMs: 5000, list: async () => { if (++polls >= 3) ac.abort(); return [{ number: 9 }]; } }, extra: { store, signal: ac.signal } });
    assert.deepEqual(r.calls, [9]);
    assert.ok(r.rows.find((x) => x.issue === 7)?.outcome !== "merged");
    assert.ok(saves.some((s) => Array.isArray(s.selMatched) && s.selMatched.includes(9)), "save() persists selMatched");
  });
  it("#6029 old state without selMatched restores an empty set: a closed pending member does not leave", async () => {
    const store = { load: () => ({ v: 1, order: [7], pending: [7], results: {} }), save: () => {}, log: () => {} };
    const ac = new AbortController();
    let polls = 0;
    const r = await harness({ issues: [], reconcile: { everyMs: 5000, list: async () => { if (++polls >= 3) ac.abort(); return []; } }, extra: { store, signal: ac.signal } });
    assert.deepEqual(r.calls, [7]);
  });
  it("#6973: an open issue merged and awaiting release (workflow:merged) is never selector work, whatever branch it merged from; #6983: a FORGE:AWAITING_RELEASE marker in the body alone does not exclude it", () => {
    const rows = [
      { number: 1, labels: [{ name: "bug" }], body: "" },
      { number: 2, labels: [{ name: "workflow:merged" }], body: "" },
      { number: 3, labels: [{ name: "bug" }], body: "<!-- FORGE:AWAITING_RELEASE -->\nmerged at abc1234" },
      { number: 4, labels: [{ name: "forge:hold" }, { name: "workflow:merged" }], body: "" },
      { number: 5, labels: [{ name: "workflow:merged-unverified" }], body: "" },
    ];
    const out = parseSelected(JSON.stringify(rows));
    assert.deepEqual(out.map((x) => x.number), [1, 3, 5]);
    assert.equal(out.excluded.merged, 1, "held rows count as held, not merged");
    assert.equal(out.excluded.held, 1);
    // a reopen strips the stale label (repairReopenedTerminal): the issue is selectable again
    assert.deepEqual(parseSelected(JSON.stringify([{ number: 2, labels: [{ name: "bug" }], body: "" }])).map((x) => x.number), [2]);
  });
  it("a failed read leaves nothing (parseSelected null)", () => {
    assert.equal(parseSelected("not json"), null);
    assert.deepEqual(parseSelected('[{"number":3,"labels":[{"name":"x"}]}]'), [{ number: 3, labels: ["x"] }]);
    assert.ok(selectArgs("o/r", "no:milestone").includes("no:milestone"));
  });
});

describe("re-admission policy (R5, R6, R8, R14)", () => {
  const rows = (o) => new Map([[9, { issue: 9, outcome: o }]]);
  it("deferred retries with exponential backoff capped at 2h", () => {
    const state = new Map();
    assert.equal(readmitDue({ results: rows("deferred"), state, now: 0 }).requeue.length, 0);
    assert.equal(readmitDue({ results: rows("deferred"), state, now: backoffMs(0) }).requeue.length, 1);
    assert.equal(backoffMs(30), DEFER_CAP_MS);
    assert.ok(backoffMs(2) > backoffMs(1));
  });
  it("held / engine-error re-admit on a version change, or after the 6h cooldown", () => {
    for (const o of ["held", "engine-error"]) {
      const state = new Map();
      readmitDue({ results: rows(o), state, now: 0, version: "1" });
      assert.equal(readmitDue({ results: rows(o), state, now: 1000, version: "1" }).requeue.length, 0);
      assert.equal(readmitDue({ results: rows(o), state, now: 2000, version: "2" }).requeue.length, 1);
      const s2 = new Map();
      readmitDue({ results: rows(o), state: s2, now: 0, version: "1" });
      assert.equal(readmitDue({ results: rows(o), state: s2, now: HELD_COOLDOWN_MS, version: "1" }).requeue.length, 1);
    }
  });
  it("a human-coded needs-human is never re-admitted", () => {
    const r = new Map([[4, { issue: 4, outcome: "needs-human", detail: "needs credentials for the payment API" }]]);
    assert.equal(readmitDue({ results: r, state: new Map(), now: 0 }).requeue.length, 0);
    assert.ok(humanCode({ outcome: "needs-human", detail: "product decision needed" }));
    assert.ok(!humanCode({ outcome: "needs-human", detail: "tests failed on lint" })); // negative example
    assert.ok(!humanCode({ outcome: "engine-error", detail: "customers table" }));
  });
  it("conformance: one more attempt after the base moves, then parked in one digest", () => {
    const row = new Map([[7, { issue: 7, outcome: "needs-human", conformance: { failed: true } }]]);
    const state = new Map();
    assert.equal(readmitDue({ results: row, state, now: 0, base: "a" }).requeue.length, 0);
    assert.equal(readmitDue({ results: row, state, now: 1, base: "a" }).requeue.length, 0);
    assert.equal(readmitDue({ results: row, state, now: 2, base: "b" }).requeue.length, 1);
    const again = readmitDue({ results: row, state, now: 3, base: "c" });
    assert.equal(again.requeue.length, 0);
    assert.deepEqual(again.parked.map((p) => p.issue), [7]);
    assert.match(needsDecisionDigest(again.parked), /needs decision \(1\): #7/);
    assert.equal(needsDecisionDigest([]), "");
  });
  it("runner requeues an ended held issue on a version change without an operator command", async () => {
    let ver = "1", polls = 0;
    const ac = new AbortController();
    const r = await harness({ issues: [1], reconcile: { everyMs: 1000, version: () => ver, list: async () => { if (++polls === 3) ver = "2"; if (polls > 8) ac.abort(); return [{ number: 1 }]; } },
      extra: { signal: ac.signal, store: seeded({ 1: { issue: 1, outcome: "held", detail: "x" } }) } });
    assert.deepEqual(r.calls, [1]);
    assert.ok(r.updates.some((u) => u.issue === 1 && u.outcome === "requeued"));
    assert.equal(r.rows[0].outcome, "merged");
  });
  it("#6517 a standing order with a tripped breaker and an empty selector stays running and admits a later match", async () => {
    const ac = new AbortController(); let polls = 0;
    const store = seeded({}, { breaker: { at: 1_000_000, transport: true, detail: "circuit breaker: 3 engine-errors within 10 min; admissions stopped" } });
    const r = await harness({ issues: [], reconcile: { everyMs: 5 * 60000, list: async () => { if (++polls > 5) ac.abort(); return polls >= 3 ? [{ number: 7 }] : []; } },
      extra: { signal: ac.signal, store, breaker: { errors: 3, window_min: 10 } } });
    assert.ok(polls >= 3, "the drained, tripped order kept reconciling instead of ending");
    assert.deepEqual(r.calls, [7], "the breaker cleared and the later match was admitted");
  });
  it("the env.* issue the engine filed never joins the order (#6483)", async () => {
    const ac = new AbortController(); let polls = 0;
    const r = await harness({ issues: [], reconcile: { everyMs: 1000, list: async () => { if (++polls > 3) ac.abort(); return []; } },
      extra: { signal: ac.signal, store: seeded({}, { envSigs: { "env.tool:x": { issues: [1, 2], number: 77 } } }) } });
    assert.deepEqual(r.calls, []);
  });
});

describe("breaker auto-reset (R9)", () => {
  it("environmental signature + cooldown + healthy pool resets; anything else does not", () => {
    const tripped = { at: 100 };
    const base = { tripped, now: 100 + 1000, cooldownMs: 500, environmental: true, poolHealthy: true };
    assert.equal(decideAutoReset(base).reset, true);
    assert.equal(decideAutoReset({ ...base, environmental: false }).reset, false);
    assert.equal(decideAutoReset({ ...base, now: 200 }).reset, false);
    assert.equal(decideAutoReset({ ...base, poolHealthy: false }).reset, false);
    assert.equal(decideAutoReset({ ...base, tripped: null }).reset, false);
  });
  it("environmental details are recognised; product failures are not", () => {
    assert.ok(environmentalDetail("sandbox.lost: VM restart"));
    assert.ok(environmentalDetail("mirror fetch ETIMEDOUT"));
    assert.ok(!environmentalDetail("assertion failed in foo.test.mjs"));
  });
});

describe("staging lane close (R11)", () => {
  it("only a merge into a non-default staging/milestone lane closes by hand", () => {
    assert.ok(closesManually("staging"));
    assert.ok(closesManually("milestone/v2"));
    assert.ok(!closesManually("main"));
    assert.ok(!closesManually(""));
  });
  it("the runner runs the lane-merge step after a merge into a staging lane", async () => {
    const closed = [];
    let polls = 0;
    const ac = new AbortController();
    await harness({ issues: [3], script: { 3: [{ terminalReason: "merged", pr: 1, lane: "staging" }] },
      reconcile: { everyMs: 1000, list: async () => { if (++polls > 2) ac.abort(); return [{ number: 3 }]; }, closeIssue: async (n, o) => closed.push([n, o.lane]) },
      extra: { signal: ac.signal } }).catch(() => null);
    assert.deepEqual(closed, [[3, "staging"]]);
  });
  it("#6973: a seam that leaves the issue open is logged awaiting-release, never closed", async () => {
    let polls = 0;
    const ac = new AbortController(), rows = [];
    await harness({ issues: [3], script: { 3: [{ terminalReason: "merged", pr: 1, lane: "staging" }] },
      reconcile: { everyMs: 1000, list: async () => { if (++polls > 2) ac.abort(); return [{ number: 3 }]; }, closeIssue: async (n, o) => ({ closed: false, awaitingRelease: o.lane }) },
      extra: { signal: ac.signal, onUpdate: (u) => rows.push(u) } }).catch(() => null);
    assert.ok(rows.some((u) => u.issue === 3 && u.outcome === "awaiting-release" && /merged into staging; left open/.test(u.detail)), JSON.stringify(rows.filter((u) => u.issue === 3).map((u) => u.outcome)));
    assert.ok(!rows.some((u) => u.issue === 3 && u.outcome === "closed"));
  });
});

describe("--status coverage (R12, R16)", () => {
  it("0 unscheduled when each open match is running/queued/backing-off/waiting/human-blocked", () => {
    const state = { pending: [2, 3, 4], running: { 1: {} }, notBefore: { 3: 9e15 }, deps: { 4: [2] }, results: { 5: { outcome: "needs-human", detail: "needs credentials" }, 6: { outcome: "deferred" } }, readmit: { 6: {} } };
    const c = coverage({ state, open: [1, 2, 3, 4, 5, 6].map((number) => ({ number })), now: 1 });
    assert.deepEqual([c.running, c.queued, c.backingOff, c.waitingDeps, c.humanBlocked, c.unscheduled], [[1], [2], [3, 6], [4], [5], []]);
  });
  it("a match nobody will run is unscheduled", () => {
    const c = coverage({ state: { pending: [], results: { 8: { outcome: "needs-human", detail: "tests failed" } } }, open: [{ number: 8 }, { number: 9 }] });
    assert.deepEqual(c.unscheduled, [8, 9]);
  });
});

describe("#6676 selector joins and freezes are not operator commands", () => {
  it("selector join is logged apart from operator add", async () => {
    let polls = 0;
    const ac = new AbortController();
    const list = async () => { if (++polls >= 4) ac.abort(); return [{ number: 1 }, { number: 2 }]; };
    const r = await harness({ issues: [], reconcile: { everyMs: 5000, list }, extra: { signal: ac.signal, getAdded: () => [3] } });
    const rowsOf = (o) => r.updates.filter((u) => u.outcome === o && u.issue == null);
    assert.ok(rowsOf("selector-joined").some((u) => u.by === "selector" && /#1/.test(u.detail) && /#2/.test(u.detail)));
    assert.ok(rowsOf("added").every((u) => u.by === "operator" && !/#1|#2/.test(u.detail)));
    assert.equal(operatorCommands(r.updates), 1);
  });
  it("operatorCommands excludes selector and children joins, freezes and hold alerts", () => {
    const rows = [{ outcome: "added", by: "operator", issue: null }, { outcome: "added", by: "selector", issue: null }, { outcome: "selector-joined", issue: null }, { outcome: "added", by: "children", issue: null },
      { outcome: "pause", freeze: "staging-red", issue: null }, { outcome: "unpause", issue: null }, { outcome: "hold", freeze: "release", issue: null }, { outcome: "hold", issue: null }, { outcome: "hold-alert", issue: null }, { outcome: "release", issue: null }];
    assert.equal(operatorCommands(rows), 3);
  });
  it("freezeKind classes staging-red and release freezes, not other reasons", () => {
    assert.equal(freezeKind("staging red, waiting for fix"), "staging-red");
    assert.equal(freezeKind("release snapshot"), "release");
    assert.equal(freezeKind("reviewing issue 12"), null);
    assert.equal(freezeKind(undefined), null);
  });
});

describe("#6764 closeIssue seam honours the lane's keep-open decision", () => {
  const seam = async (view, pr, row) => {
    const calls = [];
    const gh = async (a) => { calls.push(a); if (a[0] === "issue" && a[1] === "view") return JSON.stringify(view); if (a[0] === "pr") return JSON.stringify(pr); return a[0] === "api" ? "{}" : ""; };
    const r = await makeReconcile({ select: "x", repo: "o/r", leanIo: { gh }, lane: "staging", argv: [] });
    await r.closeIssue(7, { lane: "staging", row });
    return calls;
  };
  it("closeIssue seam leaves a Left-open issue open", async () => {
    const calls = await seam({ labels: [], comments: [{ body: "<!-- FORGE:TRACKED -->\n## Left open: partial\nMerged by PR #1" }] });
    assert.ok(!calls.some((a) => a[0] === "issue" && a[1] === "close"));
  });
  it("#6973: closeIssue seam never closes a lane-merged issue: it ensures workflow:merged and reports awaiting release", async () => {
    const calls = await seam({ labels: [], comments: [] });
    assert.ok(!calls.some((a) => a[0] === "issue" && a[1] === "close"));
    assert.ok(calls.some((a) => a[0] === "issue" && a[1] === "edit" && a.includes("workflow:merged")));
  });
});

describe("#6765 closeIssue seam needs the PR merged", () => {
  const seam = async (pr) => {
    const calls = [];
    const gh = async (a) => { calls.push(a); if (a[0] === "issue" && a[1] === "view") return JSON.stringify({ labels: [], comments: [] }); if (a[0] === "pr") return JSON.stringify(pr); return a[0] === "api" ? "{}" : ""; };
    const r = await makeReconcile({ select: "x", repo: "o/r", leanIo: { gh }, lane: "staging", argv: [] });
    await r.closeIssue(7, { lane: "staging", row: { pr: 9 } });
    return calls;
  };
  it("an OPEN PR keeps the issue open with a TRACKED note", async () => {
    const calls = await seam({ state: "OPEN", baseRefName: "staging" });
    assert.ok(!calls.some((a) => a[0] === "issue" && a[1] === "close"));
    assert.ok(calls.some((a) => a[0] === "issue" && a[1] === "comment" && /FORGE:TRACKED[\s\S]*#9/.test(a.at(-1))));
  });
  it("a CLOSED unmerged PR keeps the issue open", async () => {
    const calls = await seam({ state: "CLOSED", baseRefName: "staging" });
    assert.ok(!calls.some((a) => a[0] === "issue" && a[1] === "close"));
    assert.ok(calls.some((a) => a[0] === "issue" && a[1] === "comment" && /FORGE:TRACKED[\s\S]*CLOSED/.test(a.at(-1))));
  });
  it("a row without a PR number falls back to the lane branch's PRs: a CLOSED one keeps the issue open", async () => {
    const calls = [];
    const gh = async (a) => { calls.push(a); if (a[0] === "issue" && a[1] === "view") return JSON.stringify({ labels: [], comments: [] }); if (a[0] === "pr" && a[1] === "list") return JSON.stringify([{ number: 9, state: "CLOSED", baseRefName: "staging" }]); return a[0] === "api" ? "{}" : ""; };
    const r = await makeReconcile({ select: "x", repo: "o/r", leanIo: { gh }, lane: "staging", argv: [] });
    await r.closeIssue(7, { lane: "staging", row: { pr: null } });
    assert.ok(!calls.some((a) => a[0] === "issue" && a[1] === "close"));
    assert.ok(calls.some((a) => a[0] === "issue" && a[1] === "comment" && /#9/.test(a.at(-1))));
  });
  it("a MERGED PR on another base keeps the issue open", async () => {
    const calls = await seam({ state: "MERGED", baseRefName: "main" });
    assert.ok(!calls.some((a) => a[0] === "issue" && a[1] === "close"));
  });
  it("#6973: a MERGED PR on the lane leaves the issue open with workflow:merged", async () => {
    const calls = await seam({ state: "MERGED", baseRefName: "staging" });
    assert.ok(!calls.some((a) => a[0] === "issue" && a[1] === "close"));
    assert.ok(calls.some((a) => a[0] === "issue" && a[1] === "edit" && a.includes("workflow:merged")));
  });
  it("#6973: the seam's result is reported as awaiting-release, not closed", async () => {
    const gh = async (a) => (a[0] === "issue" && a[1] === "view" ? JSON.stringify({ labels: [], comments: [] }) : a[0] === "pr" ? JSON.stringify({ state: "MERGED", baseRefName: "develop" }) : "");
    const r = await makeReconcile({ select: "x", repo: "o/r", leanIo: { gh }, lane: "develop", argv: [] });
    assert.deepEqual(await r.closeIssue(7, { lane: "develop", row: { pr: 9 } }), { closed: false, awaitingRelease: "develop" });
  });
});

describe("#6765 a hosted batch whose runner is dead fails --add/--requeue loudly", () => {
  it("silent 45 min with no lane running is dead; recent progress or a running lane is not", async () => {
    const { runnerSilence, deadRunnerFailure } = await import("../engine-cli.mjs");
    const now = 10_000_000_000, mk = (p, running) => ({ lastProgressMs: () => p, store: { peek: () => ({ running }) } });
    assert.equal(runnerSilence(mk(now - 45 * 60_000, {}), now), 45);
    assert.equal(runnerSilence(mk(now - 60_000, {}), now), null);
    assert.equal(runnerSilence(mk(now - 45 * 60_000, { 5: {} }), now), null);
    assert.throws(() => deadRunnerFailure("b1", { hosted: true }, true, 45, {}), /runner looks dead.*--resume b1/);
    assert.doesNotThrow(() => deadRunnerFailure("b1", { hosted: true }, true, null, {}));
  });
});
