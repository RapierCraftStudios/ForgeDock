// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #5986: the attempts ledger in the batch runner: readmission needs a new input hash, a lifetime budget breach escalates once,
// and the ledger survives a resume (state.json) because releaseHeld never clears it.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { orchestrate } from "./orchestrate.mjs";

const memStore = () => { let st = null; return { load: () => (st ? JSON.parse(JSON.stringify(st)) : null), save: (s) => { st = JSON.parse(JSON.stringify(s)); }, log: () => {}, peek: () => st }; };
const FAIL = { terminalReason: "needs-human", code: "ci.red", detail: "ci red: same failure" };
const MERGED = { terminalReason: "merged", pr: 1 };
const seam = (h, extra = {}) => { const notes = [], mirrored = []; return { cfg: { maxAttempts: 4, maxIdentical: 2 }, hash: async () => h.v, notify: async (x) => { notes.push(x); }, mirror: async (n, l) => { mirrored.push([n, l]); }, notes, mirrored, ...extra }; };
const run = (store, a, runOne, labels = []) => {
  const updates = [];
  return orchestrate({ issues: [1, 2], parallel: 1, pollMs: 5, store, readBody: async (n) => (n === 2 ? "**Depends on**: #1" : ""), // 2 is held behind 1: a root with a held subtree is what the label watch readmits
     attempts: a, issueLabels: async () => labels, runOne: (n, ...x) => (n === 1 ? runOne(n, ...x) : Promise.resolve(MERGED)), onUpdate: (r) => updates.push(r) }).then((rows) => ({ rows, updates }));
};

describe("#5986 attempts ledger in the batch runner", () => {
  it("needs-human label removed with an unchanged input hash: not readmitted, loop.no_new_input, label kept", async () => {
    const store = memStore(), h = { v: "H1" }, a = seam(h);
    await run(store, a, async () => FAIL);
    let ran = 0;
    const r = await run(store, a, async () => { ran++; return MERGED; });
    assert.equal(ran, 0, "no lane ran");
    assert.equal(r.rows[0].outcome, "needs-human");
    assert.ok(r.updates.some((u) => u.code === "loop.no_new_input"), JSON.stringify(r.updates));
    const refused = a.notes.filter((n) => n.code === "loop.no_new_input");
    assert.equal(refused.length, 1);
    assert.equal(refused[0].relabel, true, "the needs-human label is put back");
  });

  it("a changed input hash readmits the issue", async () => {
    const store = memStore(), h = { v: "H1" }, a = seam(h);
    await run(store, a, async () => FAIL);
    h.v = "H2";
    const r = await run(store, a, async () => MERGED);
    assert.deepEqual(r.rows.map((x) => x.outcome), ["merged", "merged"], "root and its held dependent");
  });

  it("the 2nd identical-signature failure escalates once with one comment and stops; counters survive resumes (state.json)", async () => {
    const store = memStore(), h = { v: "H1" }, a = seam(h);
    await run(store, a, async () => FAIL);
    assert.equal(a.notes.filter((n) => n.code === "escalate").length, 0);
    h.v = "H2"; const second = await run(store, a, async () => FAIL);
    assert.equal(second.rows[0].outcome, "needs-human");
    assert.equal(a.notes.filter((n) => n.code === "escalate").length, 1, "one escalation");
    assert.equal(store.peek().attempts[1].attempts, 2);
    assert.equal(store.peek().attempts[1].signatures.length, 2);
    let ran = 0;
    const again = await run(store, a, async () => { ran++; return MERGED; }); // same hash H2, label removed
    assert.equal(ran, 0);
    assert.equal(again.rows[0].outcome, "needs-human");
    assert.equal(a.notes.filter((n) => n.code === "escalate").length, 1, "still one escalation");
    h.v = "H3";
    assert.equal((await run(store, a, async () => MERGED)).rows[0].outcome, "merged", "a new input hash readmits");
  });
  it("#5931 a remote lane on another engine version ends env.engine_skew, never conformance", async () => {
    const store = memStore();
    const rows = await orchestrate({ issues: [1], parallel: 1, pollMs: 5, store, version: "1.63.0",
      envHold: { version: () => "1.63.0", maxMs: 1, watchMs: 1 },
      runOne: async () => ({ terminalReason: "needs-human", code: "recurrence.design_missing", detail: "gate fired", engineVersion: "1.61.2" }),
      remote: { max: 2, isRemote: () => true, admit: () => ({ ok: true }), onBudget: "stop", costPerMinute: 0 } });
    assert.equal(rows[0].code, "env.engine_skew");
    assert.match(rows[0].detail, /env\.engine_skew/);
    assert.equal(rows[0].outcome, "held");
  });
  it("#6476 a remote lane keeps the lane image version and source it ran on its row", async () => {
    const rows = await orchestrate({ issues: [1], parallel: 1, pollMs: 5, store: memStore(), version: "1.63.0",
      runOne: async () => ({ ...MERGED, engineVersion: "1.63.0", imageVersion: "1.63.0", imageSource: "pulled" }),
      remote: { max: 2, isRemote: () => true, admit: () => ({ ok: true }), onBudget: "stop", costPerMinute: 0 } });
    assert.equal(rows[0].imageVersion, "1.63.0");
    assert.equal(rows[0].imageSource, "pulled");
    const local = await orchestrate({ issues: [1], parallel: 1, pollMs: 5, store: memStore(), version: "1.63.0", runOne: async () => ({ ...MERGED, imageVersion: "1.63.0" }) });
    assert.equal("imageVersion" in local[0], false); // a local lane ran no pool image
  });
  it("an engine-error that breaches the lifetime attempts cap ends needs-human (escalated)", async () => {
    const store = memStore(), h = { v: "H1" }, a = seam(h, { cfg: { maxAttempts: 1, maxIdentical: 5 } });
    const r = await run(store, a, async () => ({ terminalReason: "engine-error", detail: "boom" }));
    assert.equal(r.rows[0].outcome, "needs-human");
    assert.equal(a.notes.filter((n) => n.code === "escalate").length, 1);
  });

  it("no seam or no ledger admits (a merged-first-try issue sees nothing)", async () => {
    const a = seam({ v: "H1" });
    const r = await run(memStore(), a, async () => MERGED);
    assert.equal(r.rows[0].outcome, "merged");
    assert.equal(a.notes.length, 0);
    assert.equal((await run(memStore(), null, async () => MERGED)).rows[0].outcome, "merged");
  });
});

describe("#6334 contract-class failures are recorded", () => {
  it("contract-class failures with different wording escalate after two lanes", async () => {
    const store = memStore(), a = seam({ v: "H1" });
    const details = ["No test files found, exiting with code 1", "pytest: collected 0 items"];
    let i = 0;
    const r = await run(store, a, async () => ({ terminalReason: "needs-human", code: "ci.red", detail: details[i++ % 2] }));
    assert.equal(r.rows[0].outcome, "needs-human");
    const ledger = store.peek();
    assert.ok(JSON.stringify(ledger).includes("contract.invalid"), JSON.stringify(ledger).slice(0, 300));
  });
});

describe("report-only: would the recovery have been stopped", () => {
  const REG = (d) => ({ terminalReason: "needs-human", code: "conformance.regression", detail: `does not conform after 3 builder resumes\n- ${d}`, cost_usd: 10 });
  const go = (store, a, script, extra = {}) => {
    const updates = []; let k = 0;
    return orchestrate({ issues: [1], parallel: 1, pollMs: 5, store, readBody: async () => "", recovery: { maxAttempts: 1 }, attempts: a, onUpdate: (r) => updates.push(r), runOne: async () => script[k++], ...extra })
      .then((rows) => ({ rows, ran: k, would: updates.filter((u) => u.event === "attempts.would_stop") }));
  };
  it("AlterLab#44609: 4 lanes in 2 recovery chains are all counted, every recovery still runs, enforcement still counts 2", async () => {
    const store = memStore(), h = { v: "H1" }, a = seam(h);
    const one = await go(store, a, [REG("a"), REG("b")]);
    assert.equal(one.ran, 2);
    assert.deepEqual(one.would.map((w) => w.rules), [["regression"]]);
    h.v = "H2"; let reg = store.peek().attempts[1]; // a later batch knows only the register
    const b2 = memStore(), two = await go(b2, { ...a, load: async () => reg }, [REG("c"), REG("d")]);
    assert.equal(two.ran, 2, "report-only: the recovery ran");
    assert.deepEqual(two.would.map((w) => [w.rules, w.lanes]), [[["repeat", "regression", "budget"], 3]]);
    const l = b2.peek().attempts[1];
    assert.equal(l.attempts, 2); assert.equal(l.signatures.length, 2);
    assert.deepEqual(l.lanes.map((x) => !!x.recovered), [true, false, true, false]);
  });
  it("a recovery that merges writes no ledger, and a failed register read does not seed one", async () => {
    const store = memStore(), a = seam({ v: "H1" }, { load: async () => null });
    const r = await go(store, a, [REG("a"), MERGED]);
    assert.equal(r.rows[0].outcome, "merged");
    assert.equal(store.peek().attempts, undefined);
    assert.equal(a.mirrored.length + a.notes.length, 0);
  });
  // #7078: AlterLab#43327 and #45324. Two lanes end in needs-human, then the issue comes back and fails again; the last recovery merges.
  const STUCK = (code, kinds) => ({ terminalReason: "needs-human", code, detail: `The conformance fix round made no progress: the same failing finding(s) (${kinds}) after a builder round that changed no file.`, cost_usd: 1 });
  const back = async (script, by) => { // the second lane parks the issue; the runner restarts (its per-class recovery count is gone), then `by` requeues it
    const store = memStore(), a = seam({ v: "H1" }, { cfg: { maxAttempts: 9, maxIdentical: 9 } });
    const one = await go(store, a, script.slice(0, 2)), { recoveryClasses: _c, recoveries: _r, ...st } = store.peek();
    store.save(st);
    const at = new Date(Date.now() + 1).toISOString();
    const two = await go(store, a, script.slice(2), { getRequeued: () => [{ issue: 1, reason: "scope clarified in the issue", by, at }] });
    return { rows: two.rows, ran: one.ran + two.ran, would: [...one.would, ...two.would] };
  };
  const same = [STUCK("conformance.unimplemented", "repro_red_green"), STUCK("conformance.unimplemented", "repro_red_green"), STUCK("conformance.unimplemented", "repro_red_green"), MERGED];
  const shots = [STUCK("conformance.unimplemented", "visual_screenshots_missing"), STUCK("failure.repeated", "visual_screenshots_missing"), STUCK("conformance.unimplemented", "visual_screenshots_missing"), MERGED];
  it("#7078 AlterLab#43327: failures, a person requeues, one failure: repeat does not fire; requeued by the runner it does", async () => {
    const person = await back(same, "operator"), runner = await back(same, "reconcile");
    assert.equal(person.ran, 4); assert.equal(runner.ran, 4, "report-only: every recovery ran");
    assert.deepEqual(person.would.map((w) => w.rules), []);
    assert.deepEqual(runner.would.map((w) => w.rules), [["repeat"]]);
  });
  it("#7078 AlterLab#45324: the same screenshot failure under alternating codes fires", async () => {
    const r = await back(shots, "reconcile");
    assert.equal(r.ran, 4); assert.equal(r.rows[0].outcome, "merged");
    assert.deepEqual(r.would.map((w) => [w.rules, w.code, w.lanes]), [[["repeat"], "conformance.unimplemented", 3]]);
  });
  it("#7078 a person's requeue survives a restart and a later requeue by the runner", async () => {
    const store = memStore(), a = seam({ v: "H1" }, { cfg: { maxAttempts: 9, maxIdentical: 9 } });
    await go(store, a, same.slice(0, 2));
    const { recoveryClasses: _c, recoveries: _r, ...st } = store.peek(), end = st.attempts[1].lanes.at(-1).at;
    const run2 = async (personAt) => {
      const s2 = memStore(); s2.save({ ...st, requeueApplied: ["old"], requeued: { 1: { reason: "x", by: "operator", at: "t", prior: [], ...(personAt ? { personAt } : {}) } } });
      return (await go(s2, a, same.slice(2), { getRequeued: () => [{ issue: 1, reason: "the base moved", by: "reconcile", at: "reconcile-1" }] })).would.map((w) => w.rules);
    };
    assert.deepEqual(await run2(end + 1), []);
    assert.deepEqual(await run2(null), [["repeat"]]);
  });
  it("#7078 a later batch: needs-human cleared after the park restarts the streak; the engine's own label swaps do not", async () => {
    const store = memStore(), a = seam({ v: "H1" }, { cfg: { maxAttempts: 9, maxIdentical: 9 } });
    await go(store, a, same.slice(0, 2));
    const reg = store.peek().attempts[1], end = reg.lanes.at(-1).at;
    assert.ok(end > 0);
    const later = async (heldFacts, known = reg) => (await go(memStore(), { ...a, load: async () => known }, same.slice(2), { now: () => Date.now() + 1800000, heldFacts })).would.map((w) => w.rules);
    assert.deepEqual(await later(async () => ({ removals: [end + 600000] })), []);
    assert.deepEqual(await later(async () => ({ removals: [end - 1000, end + 3000, end + 3600000] })), [["repeat"]], "the engine's own swaps: at the park (GitHub's clock ahead) and by this lane's recovery");
    const planned = { ...reg, lanes: reg.lanes.slice(0, 1) }; // the recovery was planned, but it never ended on a recorded failure
    assert.deepEqual(planned.lanes.map((l) => l.recovered), [true]);
    assert.deepEqual(await later(async () => ({ removals: [end + 3000, end + 600000] }), planned), []);
    assert.deepEqual(await later(async () => ({ removals: [end + 3000] }), planned), [["repeat"]]);
    const undated = { ...reg, lanes: reg.lanes.map(({ at: _at, ...l }) => l) }, { lanes: _l, ...oldest } = reg;
    for (const old of [undated, oldest]) assert.deepEqual(await later(async () => ({ removals: [] }), old), [], "a ledger from before #7078 has no times: not counted");
    assert.deepEqual(await later(async () => { throw new Error("gh down"); }), [], "an unreadable issue is never counted as a stop");
  });
  it("a throwing load never blocks the recovery", async () => {
    const r = await go(memStore(), seam({ v: "H1" }, { load: async () => { throw new Error("gh down"); } }), [REG("a"), MERGED]);
    assert.equal(r.rows[0].outcome, "merged");
  });
});

describe("#7033 a capped issue is not requeued", () => {
  const caps = { maxUsd: 10, maxReviews: 20 };
  const CAPPED = { terminalReason: "needs-human", code: "budget.issue_usd", detail: "Stopped", issueBudget: { usd: 10.4, reviews: 9, ...caps } };
  const go = (a, runOne, extra = {}) => orchestrate({ issues: [1], parallel: 1, pollMs: 5, store: memStore(), attempts: a, recovery: { maxAttempts: 2 }, runOne, ...extra });
  it("a lane stopped by the cap gets no recovery, no second comment and no remediation-queue label", async () => {
    const a = seam({ v: "H1" }), relabels = []; let ran = 0;
    const rows = await go(a, async () => { ran++; return CAPPED; }, { relabelNeedsHuman: async (x) => { relabels.push(x); } });
    assert.equal(ran, 1);
    assert.equal(rows[0].code, "budget.issue_usd");
    assert.equal(a.notes.length, 0); assert.equal(relabels.length, 0);
    const l = a.mirrored.at(-1)[1];
    assert.deepEqual([l.usd, l.reviews, l.capped], [10.4, 9, "budget.issue_usd"]);
  });
  it("a recoverable failure of an issue at the cap ends needs-human instead of starting a recovery", async () => {
    const a = seam({ v: "H1" }); let ran = 0;
    const rows = await go(a, async () => { ran++; return { ...FAIL, issueBudget: { usd: 3, reviews: 20, ...caps } }; });
    assert.equal(ran, 1);
    assert.equal(rows[0].outcome, "needs-human"); assert.equal(rows[0].code, "budget.issue_reviews");
    assert.equal(a.notes.length, 1);
    assert.match(a.notes[0].reason, /reviewer-session limit[\s\S]*20 of 20 reviewer sessions[\s\S]*ci\.red/);
  });
  it("under the cap the recovery still runs", async () => {
    let ran = 0;
    const rows = await go(seam({ v: "H1" }), async () => (ran++ ? MERGED : { ...FAIL, issueBudget: { usd: 3, reviews: 4, ...caps } }));
    assert.equal(ran, 2); assert.equal(rows[0].outcome, "merged");
  });
  it("removing needs-human does not restart it, even with new input; a higher limit does", async () => {
    const store = memStore(), h = { v: "H1" }, a = seam(h, { cfg: { ...caps } });
    await run(store, a, async () => CAPPED);
    h.v = "H2"; let ran = 0;
    const again = await run(store, a, async () => { ran++; return MERGED; });
    assert.equal(ran, 0);
    assert.ok(again.updates.some((u) => u.code === "budget.issue_usd"));
    assert.deepEqual(a.notes.map((x) => [x.code, x.reason]), [["budget.issue_usd", null]], "the label goes back, no new comment");
    a.cfg.maxUsd = 20;
    assert.equal((await run(store, a, async () => MERGED)).rows[0].outcome, "merged");
  });
});
