// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mergedEvidence, repairMergedParked, repairReopenedTerminal, isClassSync } from "./merged-park.mjs";

/** gh over a scripted issue: view, pr view, events, edit (records removals). */
const ghFor = ({ view = {}, prs = {}, events = "", failRemove = [] } = {}) => {
  const calls = [];
  const gh = async (a) => {
    calls.push(a.join(" "));
    if (a[0] === "issue" && a[1] === "view") return JSON.stringify(view);
    if (a[0] === "pr" && a[1] === "view") return JSON.stringify(prs[a[2]] ?? {});
    if (a[0] === "api") return events;
    if (a[0] === "issue" && a[1] === "edit") { if (failRemove.includes(a[a.indexOf("--remove-label") + 1])) throw new Error("no such label"); return ""; }
    return "";
  };
  return { gh, calls };
};
const STATE = (pr) => `x\n<!-- FORGE:STATE\n${JSON.stringify({ v: 1, issue: 7, pr })}\n-->`;
const T = (s) => new Date(s).toISOString();

describe("merged-park", () => {
  it("merged evidence from workflow:merged label, closing refs and FORGE:STATE pr", async () => {
    const lbl = ghFor({ view: { state: "OPEN", labels: [{ name: "workflow:merged" }] } });
    assert.equal((await mergedEvidence({ gh: lbl.gh, repo: "o/r", issue: 7 }))?.source, "label");
    const prs = { 41: { state: "MERGED", mergedAt: T("2026-11-17T15:43:35Z") } };
    const ref = ghFor({ view: { state: "OPEN", closedByPullRequestsReferences: [{ number: 41 }] }, prs });
    assert.equal((await mergedEvidence({ gh: ref.gh, repo: "o/r", issue: 7 }))?.pr, 41);
    const st = ghFor({ view: { state: "OPEN", body: STATE(41) }, prs });
    assert.equal((await mergedEvidence({ gh: st.gh, repo: "o/r", issue: 7 }))?.pr, 41);
    const open = ghFor({ view: { state: "OPEN", body: STATE(41) }, prs: { 41: { state: "OPEN" } } });
    assert.equal(await mergedEvidence({ gh: open.gh, repo: "o/r", issue: 7 }), null);
    assert.equal(await mergedEvidence({ gh: ghFor({ view: { state: "OPEN" } }).gh, repo: "o/r", issue: 7 }), null);
  });
  it("a reopen after the merge voids the evidence", async () => {
    const prs = { 41: { state: "MERGED", mergedAt: T("2026-11-17T15:43:35Z") } };
    const view = { state: "OPEN", closedByPullRequestsReferences: [{ number: 41 }] };
    const later = ghFor({ view, prs, events: `reopened\t${T("2026-11-18T00:00:00Z")}\t` });
    assert.equal(await mergedEvidence({ gh: later.gh, repo: "o/r", issue: 7 }), null);
    const earlier = ghFor({ view, prs, events: `reopened\t${T("2026-11-16T00:00:00Z")}\t` });
    assert.equal((await mergedEvidence({ gh: earlier.gh, repo: "o/r", issue: 7 }))?.pr, 41);
  });
  it("repair flags and clears a merged issue that keeps park labels", async () => {
    const labels = [{ name: "workflow:merged" }, { name: "remediation-queue" }, { name: "parked:env.tool_missing" }, { name: "bug" }];
    const h = ghFor();
    const out = await repairMergedParked({ gh: h.gh, repo: "o/r", issues: [{ number: 7, labels }, { number: 8, labels: [{ name: "workflow:merged" }] }] });
    assert.deepEqual(out, [{ issue: 7, flagged: ["remediation-queue", "parked:env.tool_missing"], removed: ["remediation-queue", "parked:env.tool_missing"] }]);
    assert.ok(h.calls.some((c) => c.includes("--remove-label remediation-queue")));
    assert.ok(!h.calls.some((c) => c.includes("issue edit 8")));
  });
  it("repair leaves an issue reopened after the merge parked", async () => {
    const h = ghFor({ events: `labeled\t${T("2026-11-17T00:00:00Z")}\tworkflow:merged\nreopened\t${T("2026-11-18T00:00:00Z")}\t` });
    const out = await repairMergedParked({ gh: h.gh, repo: "o/r", issues: [{ number: 7, labels: ["workflow:merged", "remediation-queue"] }] });
    assert.deepEqual(out, []);
    assert.ok(!h.calls.some((c) => c.includes("issue edit")));
  });
  it("repair lists open workflow:merged issues itself and skips pull requests", async () => {
    const calls = [];
    const gh = async (a) => { calls.push(a.join(" ")); return a[0] === "api" && a[1].includes("?state=open") ? JSON.stringify([{ number: 7, labels: [{ name: "workflow:merged" }, { name: "needs-human:external" }] }, { number: 9, pull_request: {}, labels: [{ name: "needs-human" }] }]) : ""; };
    const out = await repairMergedParked({ gh, repo: "o/r" });
    assert.deepEqual(out.map((r) => r.issue), [7]);
  });
});

describe("repairReopenedTerminal (#6681)", () => {
  const ev = (rows) => rows.map(([e, at, n = ""]) => `${e}\t${T(at)}\t${n}`).join("\n");
  it("repairReopenedTerminal clears workflow:invalid after a later reopen", async () => {
    const h = ghFor({ events: ev([["labeled", "2026-12-07T12:21:00Z", "workflow:invalid"], ["reopened", "2026-12-08T01:40:00Z"]]) });
    const out = await repairReopenedTerminal({ gh: h.gh, repo: "o/r", issues: [{ number: 7, labels: [{ name: "workflow:invalid" }, { name: "source:class-sync" }] }] });
    assert.deepEqual(out, [{ issue: 7, removed: ["workflow:invalid"] }]);
    assert.ok(h.calls.some((c) => c.includes("--remove-label workflow:invalid")));
  });
  it("clears workflow:merged after a later reopen, and each label by its own labeled time", async () => {
    const h = ghFor({ events: ev([["labeled", "2026-12-08T05:39:00Z", "workflow:merged"], ["reopened", "2026-12-08T06:00:00Z"], ["labeled", "2026-12-08T07:00:00Z", "workflow:invalid"]]) });
    const out = await repairReopenedTerminal({ gh: h.gh, repo: "o/r", issues: [{ number: 7, labels: ["workflow:merged", "workflow:invalid"] }] });
    assert.deepEqual(out, [{ issue: 7, removed: ["workflow:merged"] }]);
  });
  it("keeps a label applied after the reopen, an issue never reopened, and unreadable events", async () => {
    const after = ghFor({ events: ev([["reopened", "2026-12-08T01:00:00Z"], ["labeled", "2026-12-08T02:00:00Z", "workflow:invalid"]]) });
    assert.deepEqual(await repairReopenedTerminal({ gh: after.gh, repo: "o/r", issues: [{ number: 7, labels: ["workflow:invalid"] }] }), []);
    const never = ghFor({ events: ev([["labeled", "2026-12-08T02:00:00Z", "workflow:invalid"]]) });
    assert.deepEqual(await repairReopenedTerminal({ gh: never.gh, repo: "o/r", issues: [{ number: 7, labels: ["workflow:invalid"] }] }), []);
    const bad = async () => { throw new Error("boom"); };
    assert.deepEqual(await repairReopenedTerminal({ gh: bad, repo: "o/r", issues: [{ number: 7, labels: ["workflow:invalid"] }] }), []);
    assert.ok(!after.calls.some((c) => c.includes("issue edit")));
  });
  it("lists each terminal label on its own (a comma pair is an AND filter) and merges by issue number (#6849)", async () => {
    const calls = [];
    const gh = async (a) => {
      calls.push(a.join(" "));
      if (a[0] !== "api") return a[0] === "issue" ? "" : "";
      const q = decodeURIComponent(a[1]);
      if (/labels=workflow:merged,workflow:invalid/.test(q)) return "[]"; // AND filter: matches nothing
      if (q.includes("labels=workflow:merged&")) return JSON.stringify([{ number: 7, labels: [{ name: "workflow:merged" }] }, { number: 8, labels: [{ name: "workflow:merged" }, { name: "workflow:invalid" }] }]);
      if (q.includes("labels=workflow:invalid&")) return JSON.stringify([{ number: 8, labels: [{ name: "workflow:merged" }, { name: "workflow:invalid" }] }, { number: 9, labels: [{ name: "workflow:invalid" }] }]);
      return "";
    };
    const seen = [];
    const g2 = async (a) => { if (a[0] === "api" && a[1].includes("/timeline")) seen.push(a[1]); return gh(a); };
    await repairReopenedTerminal({ gh: g2, repo: "o/r" });
    const lists = calls.filter((c) => c.includes("issues?state=open"));
    assert.equal(lists.length, 2);
    assert.ok(lists.every((c) => !c.includes(",") && !c.includes("%2C")));
    assert.equal(new Set(calls.filter((c) => /events|timeline/.test(c)).map((c) => c.match(/issues\/(\d+)/)?.[1])).size, 3, "issues 7, 8, 9 each examined once");
  });
  it("one unreadable label query does not stop the other", async () => {
    const gh = async (a) => { if (a[0] === "api" && a[1].includes("labels=workflow%3Amerged")) throw new Error("x"); if (a[0] === "api" && a[1].includes("issues?state=open")) return JSON.stringify([{ number: 9, labels: [{ name: "workflow:invalid" }] }]); return ""; };
    const calls = [];
    await repairReopenedTerminal({ gh: async (a) => { calls.push(a.join(" ")); return gh(a); }, repo: "o/r" });
    assert.ok(calls.some((c) => /issues\/9\//.test(c)));
  });
  it("class-sync issue is not closed on a verdict: isClassSync names only source:class-sync", () => {
    assert.equal(isClassSync({ labels: [{ name: "source:class-sync" }] }), true);
    assert.equal(isClassSync({ labels: ["bug", "source:class-sync"] }), true);
    assert.equal(isClassSync({ labels: [{ name: "bug" }, { name: "class-sync" }] }), false);
    assert.equal(isClassSync({}), false);
  });
});
