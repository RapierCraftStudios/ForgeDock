// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { evaluateHold, hasPromotionEvidence, isPartialHandOff, dependencyRefs } from "./promotion-evidence.mjs";
import { skipLabelHit } from "./issuewatch-parity.mjs";
import { buildPlan } from "./release-plan.mjs";
import { sweepParked } from "./parked-sweep.mjs";

const SHA = "a".repeat(40);
const TRACKED = { body: "<!-- FORGE:TRACKED -->\nR4/R5 deferred, tracked in #9" };
const DEP = { body: "<!-- FORGE:DEPENDENCY -->\n## Waiting on #9\nupstream" };

/** prs: merged PRs of the issue; onDefault: is their merge commit on origin/main; open: issue numbers that are open. */
function io({ prs = [], onDefault = false, open = [], labels = ["awaiting-promotion"], comments = [] } = {}) {
  const w = { edits: [] };
  w.gh = async (a) => {
    if (a[0] === "pr") return JSON.stringify(prs);
    if (a[0] === "issue" && a[1] === "list") return JSON.stringify(labels.includes(a[a.indexOf("--label") + 1]) ? [{ number: 7 }] : []);
    if (a[0] === "issue" && a[1] === "view") { const n = Number(a[2]); return JSON.stringify(n === 7 ? { number: 7, state: "OPEN", title: "", body: "x", labels: labels.map((name) => ({ name })), comments } : { state: open.includes(n) ? "OPEN" : "CLOSED" }); }
    if (a[0] === "issue" && a[1] === "edit") { w.edits.push(a); return ""; }
    throw new Error(`unexpected gh ${a.join(" ")}`);
  };
  w.git = async (a) => { if (a[0] === "merge-base") { if (onDefault) return ""; throw Object.assign(new Error("exit 1"), { code: 1 }); } throw new Error(`unexpected git ${a.join(" ")}`); };
  return w;
}
const PR = { number: 5, baseRefName: "staging", mergeCommit: { oid: SHA } };
const hold = (o, comments = o.comments ?? []) => evaluateHold({ n: 7, repo: "o/r", io: io(o), def: "main", comments });

describe("promotion evidence (#6680)", () => {
  it("unmerged issue gets no label evidence; with an open FORGE:DEPENDENCY it maps to workflow:waiting-dependency", async () => {
    assert.equal(await hasPromotionEvidence({ n: 7, repo: "o/r", io: io(), def: "main" }), false);
    assert.equal((await hold({})).action, "clear");
    assert.equal((await hold({ open: [9] }, [DEP])).action, "waiting-dependency");
    assert.equal((await hold({ open: [] }, [DEP])).action, "clear", "a closed dependency does not park");
  });
  it("a PR merged to a non-default lane and not on main is evidence; unreadable PRs change nothing", async () => {
    assert.equal(await hasPromotionEvidence({ n: 7, repo: "o/r", io: io({ prs: [PR] }), def: "main" }), true);
    const bad = { gh: async () => { throw new Error("rate limit"); } };
    assert.equal((await evaluateHold({ n: 7, repo: "o/r", io: bad, def: "main" })).action, "keep");
  });
  it("a fix merged from a non-lane branch is evidence, found by its closing reference or FORGE:TRAJECTORY (#6849)", async () => {
    const w = io({});
    const hand = { number: 6, title: "fix: thing", body: "Closes #7", baseRefName: "staging", mergeCommit: { oid: SHA } };
    const other = { number: 8, title: "unrelated", body: "mentions #77", baseRefName: "staging", mergeCommit: { oid: "b".repeat(40) } };
    w.gh = ((orig) => async (a) => (a[0] === "pr" ? JSON.stringify(a.includes("--head") ? [] : [hand, other]) : orig(a)))(w.gh);
    assert.equal((await evaluateHold({ n: 7, repo: "o/r", io: w, def: "main" })).evidence, true);
    const none = io({});
    none.gh = ((orig) => async (a) => (a[0] === "pr" ? JSON.stringify(a.includes("--head") ? [] : [other]) : orig(a)))(none.gh);
    assert.equal((await evaluateHold({ n: 7, repo: "o/r", io: none, def: "main" })).action, "clear");
    const traj = { body: `<!-- FORGE:TRAJECTORY -->\nmerged at ${SHA}`, author_association: "OWNER", user: { login: "x", type: "User" } };
    const t = await evaluateHold({ n: 7, repo: "o/r", io: io({}), def: "main", comments: [traj] });
    assert.equal(t.evidence, true, JSON.stringify(t));
    const ghShape = { body: `<!-- FORGE:TRAJECTORY -->\nmerged at ${SHA}`, authorAssociation: "OWNER", author: { login: "x", is_bot: false } }; // `gh issue view --json comments` (issuewatch, parked-sweep)
    const g = await evaluateHold({ n: 7, repo: "o/r", io: io({}), def: "main", comments: [ghShape] });
    assert.equal(g.evidence, true, JSON.stringify(g));
    const untrusted = await evaluateHold({ n: 7, repo: "o/r", io: io({}), def: "main", comments: [{ ...ghShape, authorAssociation: "NONE" }] });
    assert.equal(untrusted.action, "clear");
  });
  it("post-release: the PR now on main clears the label (never needs-human)", async () => {
    const h = await hold({ prs: [PR], onDefault: true });
    assert.equal(h.action, "clear");
    const w = io({ prs: [PR], onDefault: true });
    const rows = await sweepParked({ repo: "o/r", io: w, defaultBranch: "main" });
    assert.deepEqual(rows.map((r) => [r.issue, r.outcome]), [[7, "released"]]);
    assert.ok(w.edits.every((a) => !a.includes("needs-human")) && w.edits.some((a) => a.includes("--remove-label")));
  });
  it("sweep: a stale hold behind an open dependency re-parks as waiting-dependency; evidence keeps the label", async () => {
    const w = io({ open: [9], comments: [DEP] }); // the add-label edit is its own call
    const rows = await sweepParked({ repo: "o/r", io: w, defaultBranch: "main" });
    assert.equal(rows[0].outcome, "released");
    assert.ok(w.edits.some((a) => a.includes("workflow:waiting-dependency")) && w.edits.every((a) => !a.includes("needs-human")));
    const k = io({ prs: [PR] });
    assert.equal((await sweepParked({ repo: "o/r", io: k, defaultBranch: "main" }))[0].outcome, "still-parked");
    assert.equal(k.edits.length, 0);
  });
  it("partial hand-off: the label stays but selectors admit the issue; a plain labelled issue is still skipped", () => {
    assert.equal(isPartialHandOff([TRACKED]), true);
    assert.equal(isPartialHandOff([{ body: "<!-- FORGE:TRACKED kind=remediation -->" }, { body: "hello" }]), false);
    assert.deepEqual(dependencyRefs([{ body: "<!-- FORGE:DEPENDENCY -->\n## Dependency satisfied #9" }]), []);
    const labels = [{ name: "awaiting-promotion" }];
    assert.equal(skipLabelHit({ labels, comments: [TRACKED] }, ["awaiting-promotion"]), null);
    assert.equal(skipLabelHit({ labels, comments: [] }, ["awaiting-promotion"]), "awaiting-promotion");
    const issue = (comments) => ({ number: 7, title: "t", body: "", labels: [{ name: "awaiting-promotion" }], comments });
    const plan = (comments) => buildPlan({ issues: [issue(comments)], policy: {}, now: 0 });
    assert.match(JSON.stringify(plan([])), /plan\.skip_labels/);
    assert.doesNotMatch(JSON.stringify(plan([TRACKED])), /plan\.skip_labels/);
  });
});
