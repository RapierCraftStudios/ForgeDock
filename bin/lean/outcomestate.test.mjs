// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { bindDeclared, bindOutcome, evaluateOutcomes, pendingOutcomes, outcomeRecord, observedOf, OUTCOME_MARKER } from "./outcomestate.mjs";
import { closeMergedIssue } from "./lean.mjs";
import { formatDueSummary } from "./postdeploy-monitor.mjs";

const T0 = Date.parse("2026-11-01T00:00:00Z"), D = 24 * 3600e3;
const BODY = "## Acceptance Criteria\n\n- [ ] `R1: latency drops` — post-deploy: [check:lat] latency\n";
const CHECKS = (baseline = { metric: "p95", value: 100, better: "lower" }) => JSON.stringify({ lat: { run: "echo 80", for: "7d", ...(baseline ? { baseline } : {}) } });
const pendingRec = (o = {}) => ({ authorAssociation: "OWNER", author: { login: "bot" }, body: `<!-- ${OUTCOME_MARKER} -->\n## Outcome: pending\n${JSON.stringify({ state: "pending", check: "lat", metric: "p95", baseline: 100, better: "lower", window_ms: 7 * D, at: new Date(T0).toISOString(), ...o })}\n` });

function world({ body = BODY, comments = [], file = CHECKS(), out = "80", code = 0, misses = [], list = [{ number: 9 }] } = {}) {
  const w = { gh: [], spawned: [] };
  w.io = {
    gh: async (a) => {
      w.gh.push(a);
      const k = a.slice(0, 2).join(" ");
      if (k === "issue view") return JSON.stringify({ number: 9, state: "CLOSED", body, labels: [], comments: w.comments ?? comments });
      if (k === "issue list" && a.includes("--search")) return JSON.stringify(misses);
      if (k === "issue list") return JSON.stringify(list);
      if (k === "issue create") return "https://github.com/o/r/issues/77\n";
      return "";
    },
    git: async (a) => { if (a[0] === "show") { if (file == null) throw new Error("missing"); return file; } return ""; },
  };
  w.spawn = async (o) => { w.spawned.push(o.run); return { code, stdout: out, stderr: "" }; };
  return w;
}
const run = async (w, now = T0 + D) => evaluateOutcomes({ issues: await pendingOutcomes({ repo: "o/r", io: w.io }), repo: "o/r", def: "main", cwd: "/repo", io: w.io, now, config: { env: [], timeoutS: 5 }, env: {}, spawn: w.spawn });
const calls = (w, k) => w.gh.filter((a) => a.slice(0, 2).join(" ") === k);

describe("outcome state (#6654)", () => {
  it("binds outcome:pending with the check id and baseline at merge", async () => {
    const w = world();
    const b = await bindOutcome({ gh: w.io.gh, git: w.io.git, repo: "o/r", issue: 9, def: "main", now: () => T0 });
    assert.equal(b.id, "lat");
    const c = calls(w, "issue comment")[0][calls(w, "issue comment")[0].indexOf("--body") + 1];
    const rec = outcomeRecord(c);
    assert.deepEqual([rec.state, rec.check, rec.baseline, rec.metric], ["pending", "lat", 100, "p95"]);
    assert.ok(calls(w, "issue edit").some((a) => a.includes("outcome:pending")));
  });

  it("an issue with no bound baseline check stays unstated", async () => {
    for (const w of [world({ file: CHECKS(null) }), world({ body: "no checks here" }), world({ file: null })]) {
      assert.equal(await bindOutcome({ gh: w.io.gh, git: w.io.git, repo: "o/r", issue: 9, def: "main" }), null);
      assert.equal(calls(w, "issue comment").length, 0); assert.equal(calls(w, "issue edit").length, 0);
    }
  });

  it("met: observed better than baseline sets outcome:met with the numbers", async () => {
    const w = world({ comments: [pendingRec()] });
    const rows = await run(w);
    assert.equal(rows[0].outcome, "outcome-met");
    const c = calls(w, "issue comment")[0]; const rec = outcomeRecord(c[c.indexOf("--body") + 1]);
    assert.deepEqual([rec.state, rec.baseline, rec.observed], ["met", 100, 80]); assert.ok(rec.window.until);
    assert.ok(calls(w, "issue edit")[0].includes("outcome:met")); assert.equal(calls(w, "issue create").length, 0);
  });

  it("missed: files exactly one follow-up naming the original issue", async () => {
    const w = world({ comments: [pendingRec()], out: "120" });
    const rows = await run(w);
    assert.equal(rows[0].outcome, "outcome-missed"); assert.equal(rows[0].followup, "77");
    const create = calls(w, "issue create"); assert.equal(create.length, 1);
    assert.match(create[0][create[0].indexOf("--body") + 1], /Outcome of: #9/);
    assert.ok(calls(w, "issue edit")[0].includes("outcome:missed"));
  });

  it("missed: an existing follow-up for the same check is reused, not filed again", async () => {
    const misses = [{ number: 55, body: "<!-- FORGE:OUTCOME_MISS -->\n- Check: `lat`\n- Outcome of: #9\n" }];
    const w = world({ comments: [pendingRec()], out: "120", misses });
    const rows = await run(w);
    assert.equal(rows[0].followup, "55"); assert.equal(calls(w, "issue create").length, 0);
  });

  it("no data inside the window stays pending; past the window it is unknown", async () => {
    let w = world({ comments: [pendingRec()], out: "no number", code: 1 });
    assert.equal((await run(w))[0].outcome, "outcome-pending");
    w = world({ comments: [pendingRec()], out: "", code: 1 });
    const rows = await run(w, T0 + 8 * D);
    assert.equal(rows[0].outcome, "outcome-unknown");
    assert.equal(calls(w, "issue edit").length, 0); // left pending, reported
    assert.match(formatDueSummary(rows), /outcome unknown #9/);
  });

  it("double evaluation is idempotent: a decided issue is skipped", async () => {
    const w = world({ comments: [pendingRec()] });
    await run(w);
    const decided = calls(w, "issue comment")[0][calls(w, "issue comment")[0].indexOf("--body") + 1];
    const w2 = world({ comments: [pendingRec(), { authorAssociation: "OWNER", author: { login: "bot" }, body: decided }], out: "120" });
    assert.deepEqual(await run(w2), []); assert.equal(calls(w2, "issue comment").length, 0); assert.equal(calls(w2, "issue create").length, 0);
  });

  it("observedOf takes the last number and ignores text without one (negative)", () => {
    assert.equal(observedOf("p95 ms: 87.5\n"), 87.5); assert.equal(observedOf("ok"), null);
  });

  it("closeMergedIssue still closes completed and labels; outcome binding is optional", async () => {
    const w = world();
    await closeMergedIssue({ gh: w.io.gh, repo: "o/r", issue: 9 });
    assert.ok(calls(w, "issue close").some((a) => a.includes("completed")));
    assert.equal(calls(w, "issue comment").length, 0);
    const w2 = world();
    await closeMergedIssue({ gh: w2.io.gh, repo: "o/r", issue: 9, outcome: { git: w2.io.git, def: "main" } });
    assert.ok(calls(w2, "issue close").length === 1 && calls(w2, "issue edit").some((a) => a.includes("outcome:pending")));
  });

  it("bindDeclared refuses an untrusted issue author (#6756)", async () => {
    const decl = { run: "echo 80", threshold: { op: "<", value: 90 }, windowMs: D };
    for (const authorTrusted of [false, undefined, "true"]) {
      const w = world();
      assert.equal(await bindDeclared({ gh: w.io.gh, repo: "o/r", issue: 9, decl, authorTrusted, now: () => T0 }), null);
      assert.equal(calls(w, "issue comment").length, 0); assert.equal(calls(w, "issue edit").length, 0);
    }
    const w = world();
    const rec = await bindDeclared({ gh: w.io.gh, repo: "o/r", issue: 9, decl, authorTrusted: true, now: () => T0 });
    assert.equal(rec.run, "echo 80"); assert.equal(calls(w, "issue comment").length, 1);
  });
});
