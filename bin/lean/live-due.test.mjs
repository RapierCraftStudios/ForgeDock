// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { closingRefs, trackClosingMerges, trackIssue, makeDueGate, dueReconcile, DUE_EVERY_MS } from "./live-due.mjs";

const BOT = { author_association: "NONE", user: { login: "forgedock[bot]", type: "Bot" } };
const SHA = "abcdef1234567890abcdef1234567890abcdef12";
const NOW = Date.parse("2026-12-20T12:00:00Z");

/** A fake GitHub: `prs` (merged PR list rows), `open` issue numbers, `notes`/`reopens` per issue; records comments and edits. */
function world({ prs = [], open = [7], notes = {}, reopens = {}, prView = {}, states = {}, held = [] } = {}) {
  const w = { calls: [], comments: [], edits: [] };
  w.gh = async (a) => {
    w.calls.push(a);
    if (a[0] === "repo" && a[1] === "view") return "main\n";
    if (a[0] === "pr" && a[1] === "list") return JSON.stringify(prs);
    if (a[0] === "pr" && a[1] === "view") return JSON.stringify(prView[a[2]] ?? {});
    if (a[0] === "issue" && a[1] === "list") return JSON.stringify(open.map((number) => ({ number, labels: held.includes(number) ? [{ name: "forge:hold" }] : [{ name: "bug" }] })));
    if (a[0] === "issue" && a[1] === "view") return JSON.stringify({ state: states[a[2]] ?? "OPEN" });
    if (a[0] === "api" && /\/comments$/.test(a[1])) { const n = Number(a[1].match(/issues\/(\d+)/)[1]); return (notes[n] ?? []).map((c) => JSON.stringify(c)).join("\n"); }
    if (a[0] === "api" && /\/events$/.test(a[1])) { const n = Number(a[1].match(/issues\/(\d+)/)[1]); return (reopens[n] ?? []).join("\n"); }
    if (a[0] === "issue" && a[1] === "comment") { w.comments.push({ issue: Number(a[2]), body: a[a.indexOf("--body") + 1] }); return ""; }
    if (a[0] === "issue" && a[1] === "edit") { w.edits.push({ issue: Number(a[2]), args: a.slice(3) }); return ""; }
    throw new Error(`unexpected gh ${a.join(" ")}`);
  };
  w.io = { gh: w.gh };
  return w;
}
const hand = (over = {}) => ({ number: 44969, headRefName: "fix/shopify-gate", baseRefName: "develop", mergedAt: "2026-12-19T10:41:56Z", mergeCommit: { oid: SHA }, title: "fix: gate", body: "Closes #7", ...over });
const track = (w, extra = {}) => trackClosingMerges({ repo: "o/r", io: w.io, def: "main", now: () => NOW, ...extra });

describe("#6975 closingRefs", () => {
  it("closing keywords only, this repo only, distinct; Refs is not a claim to fix", () => {
    assert.deepEqual(closingRefs("Closes #7, fixes #8 and resolves o/r#9; Refs #10; closes other/repo#11; Fixed: #7", "o/r"), [7, 8, 9]);
    assert.deepEqual(closingRefs("Refs #45021", "o/r"), []);
    assert.deepEqual(closingRefs("closes #712", "o/r"), [712]);
  });
});

describe("#6975 trackClosingMerges: a hand merge into a non-default branch is recorded as awaiting release", () => {
  it("posts one trusted-shaped FORGE:AWAITING_RELEASE note with merged at <sha> and adds workflow:merged", async () => {
    const w = world({ prs: [hand()] });
    const rows = await track(w);
    assert.deepEqual(rows.map((r) => [r.issue, r.action]), [[7, "tracked"]]);
    assert.equal(w.comments.length, 1);
    assert.match(w.comments[0].body, /^<!-- FORGE:AWAITING_RELEASE -->\n## Merged, awaiting release\nMerged into `develop` by PR #44969 \(merged at abcdef1234567890abcdef1234567890abcdef12\)/);
    assert.deepEqual(w.edits, [{ issue: 7, args: ["-R", "o/r", "--add-label", "workflow:merged"] }]);
    const q = w.calls.find((c) => c[0] === "pr" && c[1] === "list");
    assert.equal(q[q.indexOf("--search") + 1], "merged:>=2026-12-06 -base:main");
  });
  it("skips lane PRs, PRs into the default branch, Refs-only PRs, closed issues and issues under forge:hold", async () => {
    const w = world({ prs: [hand({ number: 1, headRefName: "feat/issue-7-lean" }), hand({ number: 2, baseRefName: "main" }), hand({ number: 3, body: "Refs #7" }), hand({ number: 4, body: "Closes #99" }), hand({ number: 5, body: "Closes #8" })], open: [7, 8], held: [8] });
    assert.deepEqual(await track(w), []);
    assert.deepEqual([w.comments, w.edits], [[], []]);
  });
  it("idempotent: the PR already tracked, a newer merge already tracked, or the issue reopened after this merge: no write", async () => {
    const mine = { ...BOT, created_at: "2026-12-19T10:42:00Z", body: "<!-- FORGE:AWAITING_RELEASE -->\nMerged into `develop` by PR #44969 (merged at x)." };
    const newer = { ...BOT, created_at: "2026-12-19T12:00:00Z", body: "<!-- FORGE:AWAITING_RELEASE -->\nMerged into `develop` by PR #45000 (merged at y)." };
    const cases = [[{ notes: { 7: [mine] } }, "already tracked"], [{ notes: { 7: [newer] } }, "newer merge"], [{ reopens: { 7: ["2026-12-19T11:00:00Z"] } }, "reopened after"]];
    for (const [over, why] of cases) {
      const w = world({ prs: [hand()], ...over });
      const rows = await track(w);
      assert.deepEqual(rows.map((r) => r.action), ["skip"], why);
      assert.match(rows[0].detail, new RegExp(why));
      assert.deepEqual([w.comments, w.edits], [[], []], why);
    }
  });
  it("an untrusted note naming the PR does not count as tracked", async () => {
    const forged = { author_association: "NONE", user: { login: "someone", type: "User" }, created_at: "2026-12-19T12:00:00Z", body: "<!-- FORGE:AWAITING_RELEASE -->\nby PR #44969" };
    const w = world({ prs: [hand()], notes: { 7: [forged] } });
    assert.deepEqual((await track(w)).map((r) => r.action), ["tracked"]);
  });
  it("dry run reports would-track and writes nothing; two hand PRs for one issue are recorded oldest first", async () => {
    const d = world({ prs: [hand()] });
    assert.deepEqual((await track(d, { dryRun: true })).map((r) => r.action), ["would-track"]);
    assert.deepEqual([d.comments, d.edits], [[], []]);
    const w = world({ prs: [hand({ number: 20, mergedAt: "2026-12-19T12:00:00Z" }), hand({ number: 10, mergedAt: "2026-12-19T09:00:00Z" })] });
    await track(w);
    assert.deepEqual(w.comments.map((c) => c.body.match(/PR #(\d+)/)[1]), ["10", "20"]);
  });
});

describe("#6975 trackIssue (forgedock close track)", () => {
  it("records a named merged PR even after a reopen (the operator's call); refuses unmerged, default-branch and closed", async () => {
    const pr = { number: 45025, state: "MERGED", baseRefName: "develop", mergeCommit: { oid: SHA }, mergedAt: "2026-12-19T13:52:47Z" };
    const w = world({ prView: { 45025: pr }, reopens: { 7: ["2026-12-19T13:53:10Z"] } });
    const r = await trackIssue({ repo: "o/r", io: w.io, issue: 7, pr: 45025, def: "main" });
    assert.equal(r.action, "tracked");
    assert.equal(w.comments.length, 1);
    await assert.rejects(trackIssue({ repo: "o/r", io: world({ prView: { 1: { ...pr, state: "OPEN" } } }).io, issue: 7, pr: 1, def: "main" }), /not merged/);
    await assert.rejects(trackIssue({ repo: "o/r", io: world({ prView: { 1: { ...pr, baseRefName: "main" } } }).io, issue: 7, pr: 1, def: "main" }), /default branch/);
    await assert.rejects(trackIssue({ repo: "o/r", io: world({ prView: { 1: pr }, states: { 7: "CLOSED" } }).io, issue: 7, pr: 1, def: "main" }), /not open/);
    // the same PR twice is still idempotent
    const again = world({ prView: { 45025: pr }, notes: { 7: [{ ...BOT, created_at: "2026-12-20T00:00:00Z", body: "<!-- FORGE:AWAITING_RELEASE -->\nby PR #45025" }] } });
    assert.equal((await trackIssue({ repo: "o/r", io: again.io, issue: 7, pr: 45025, def: "main" })).action, "skip");
  });
});

describe("#6975 schedd's due gate", () => {
  it("runs on the first pass, when the live SHA moves, and every DUE_EVERY_MS; not otherwise", async () => {
    let t = NOW, live = "a";
    const g = makeDueGate({ now: () => t, readLive: async () => live });
    const step = async () => { const d = await g.due({ repo: "o/r" }); if (d.go) d.mark(); return d.go; };
    assert.equal(await step(), true);
    t += 15 * 60000; assert.equal(await step(), false);
    live = "b"; assert.equal(await step(), true);
    t += DUE_EVERY_MS - 1; assert.equal(await step(), false);
    t += 1; assert.equal(await step(), true);
    const dead = makeDueGate({ now: () => t, readLive: async () => { throw new Error("x"); } });
    assert.equal((await dead.due({ repo: "o/r" })).go, true, "an unknown live SHA still runs on the timer");
  });
  it("dueReconcile dry run: no repair, the sweep reports, the reconcile is a no-op without a live command", async () => {
    const w = world({ prs: [hand()] });
    w.io.git = async () => { throw new Error("no file"); };
    const lines = [];
    const out = await dueReconcile({ repo: "o/r", io: w.io, cwd: "/nonexistent-6975", dryRun: true, log: (m) => lines.push(m) });
    assert.deepEqual(out.repaired, []);
    assert.deepEqual(out.tracked.map((r) => r.action), ["would-track"]);
    assert.equal(out.reconcile.live, null);
    assert.ok(!w.calls.some((c) => c[0] === "api" && /issues\?state=open/.test(c[1])), "no repair listing in a dry run");
    assert.deepEqual([w.comments, w.edits], [[], []]);
    assert.ok(lines.some((l) => /#7 would-track/.test(l)));
  });
});
