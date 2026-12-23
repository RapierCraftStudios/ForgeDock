// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { test } from "node:test";
import assert from "node:assert/strict";
import { commitState, attributeRed, prFromSubject, stagingRedPass, stagingRedKey } from "./stagingred.mjs";

const run = (name, conclusion, status = "completed") => ({ name, status, conclusion });
/** A fake gh: `log` is newest first [{sha, subject, checks}]; created issues are recorded. */
const fake = (log, { existing = [] } = {}) => {
  const created = [], calls = [];
  const gh = async (a) => {
    calls.push(a.join(" "));
    const p = a[1] ?? "";
    if (a[0] === "api" && /\/commits\?sha=/.test(p)) return log.map((c) => JSON.stringify({ sha: c.sha, subject: c.subject })).join("\n");
    if (a[0] === "api" && /\/check-suites/.test(a.join(" "))) { const c = log.find((x) => a.join(" ").includes(x.sha)); return (c?.suites ?? []).map((k) => JSON.stringify(k)).join("\n"); }
    if (a[0] === "api" && /\/check-runs/.test(a.join(" "))) { const c = log.find((x) => a.join(" ").includes(x.sha)); return (c?.checks ?? []).map((k) => JSON.stringify(k)).join("\n"); }
    if (a[0] === "api" && /\/pulls/.test(p)) return "";
    if (a[0] === "issue" && a[1] === "list") return JSON.stringify(existing);
    if (a[0] === "issue" && a[1] === "create") { created.push({ title: a[a.indexOf("--title") + 1], body: a[a.indexOf("--body") + 1], labels: a.filter((x, i) => a[i - 1] === "--label") }); return "https://github.com/o/r/issues/900\n"; }
    return "";
  };
  return { gh, created, calls };
};
const LOG = [
  { sha: "c3".padEnd(40, "3"), subject: "feat: later (#103)", checks: [run("Unit tests", "failure")] },
  { sha: "c2".padEnd(40, "2"), subject: "fix: culprit (#102)", checks: [run("Unit tests", "failure"), run("lint", "success")] },
  { sha: "c1".padEnd(40, "1"), subject: "chore: ok (#101)", checks: [run("Unit tests", "success")] },
];

test("commitState: cancelled is unsettled, not red", () => {
  assert.equal(commitState([run("a", "cancelled")]).state, "pending");
  assert.equal(commitState([run("a", "cancelled"), run("b", "success")]).state, "pending");
  const mixed = commitState([run("a", "cancelled"), run("b", "failure")]);
  assert.equal(mixed.state, "red");
  assert.deepEqual(mixed.failing, [{ name: "b", conclusion: "failure" }]);
  assert.equal(commitState([run("a", "timed_out")]).state, "red");
});

test("commitState: pending and empty are not red", () => {
  assert.equal(commitState([run("a", null, "in_progress")]).state, "pending");
  assert.equal(commitState([run("a", "success"), run("b", "skipped")]).state, "green");
  assert.equal(commitState([]).state, "none");
});

test("attribution: a superseded (cancelled) head files nothing and does not bound the look-back", () => {
  const log = [{ sha: "d", subject: "s (#9)", ...commitState([run("x", "cancelled")]) }];
  assert.equal(attributeRed(log), null);
  const withRed = [log[0], { sha: "c", subject: "bad (#8)", ...commitState([run("x", "failure")]) }, { sha: "b", subject: "ok (#7)", ...commitState([run("x", "success")]) }];
  assert.equal(attributeRed(withRed).subject, "bad (#8)");
});

test("attribution: the first red after the last green, not the newest red", () => {
  const att = attributeRed(LOG.map((c) => ({ sha: c.sha, subject: c.subject, ...commitState(c.checks) })));
  assert.equal(att.subject, "fix: culprit (#102)");
  assert.equal(att.lastGreen, LOG[2].sha);
  assert.equal(att.noGreen, false);
});

test("attribution: green head or pending head files nothing", () => {
  assert.equal(attributeRed([{ sha: "a", subject: "x", state: "green", failing: [] }, { sha: "b", subject: "y", state: "red", failing: [] }]), null);
  assert.equal(attributeRed([{ sha: "a", subject: "x", state: "pending", failing: [] }]), null);
});

test("prFromSubject: squash and merge-commit forms; a plain subject has no PR", () => {
  assert.equal(prFromSubject("fix: x (#12)"), 12);
  assert.equal(prFromSubject("Merge pull request #34 from o/branch"), 34);
  assert.equal(prFromSubject("fix: mentions #5 in the middle"), null);
});

test("stagingred files one issue linking the merging PR, labelled staging-red", async () => {
  const { gh, created } = fake(LOG);
  const r = await stagingRedPass({ gh, repo: "o/r", staging: "staging", state: {} });
  assert.deepEqual([r.red, r.pr, r.issue, r.created], [true, 102, 900, true]);
  assert.equal(created.length, 1);
  assert.match(created[0].title, /Staging CI red at c222222.*PR #102/);
  assert.match(created[0].body, /pull\/102/);
  assert.ok(created[0].body.includes(stagingRedKey("staging", LOG[1].sha)));
  assert.match(created[0].body, /`Unit tests` \(failure\)/);
  assert.deepEqual(created[0].labels, ["staging-red"]);
});

test("a second pass over the same red sha files nothing (batch state), and an existing issue is reused", async () => {
  const state = {};
  const a = fake(LOG);
  await stagingRedPass({ gh: a.gh, repo: "o/r", staging: "staging", state });
  const again = await stagingRedPass({ gh: a.gh, repo: "o/r", staging: "staging", state });
  assert.equal(again.skipped, "already handled this batch");
  assert.equal(a.created.length, 1);
  const body = `${stagingRedKey("staging", LOG[1].sha)}\nold`;
  const b = fake(LOG, { existing: [{ number: 55, state: "OPEN", body, author: { login: "app/x" }, createdAt: "2026-12-01T00:00:00Z" }] });
  const r = await stagingRedPass({ gh: b.gh, repo: "o/r", staging: "staging", state: {} });
  assert.equal(b.created.length <= 1, true);
  assert.ok(r.red);
});

test("green staging files nothing; the per-batch cap holds; an unreadable staging is no evidence", async () => {
  const green = fake([{ sha: "g".padEnd(40, "g"), subject: "ok (#1)", checks: [run("Unit tests", "success")] }]);
  assert.deepEqual(await stagingRedPass({ gh: green.gh, repo: "o/r", staging: "staging" }), { red: false });
  assert.equal(green.created.length, 0);
  const capped = fake(LOG);
  const r = await stagingRedPass({ gh: capped.gh, repo: "o/r", staging: "staging", state: { issues: 3 }, cap: 3 });
  assert.match(r.skipped, /cap 3/);
  assert.equal(capped.created.length, 0);
  const bad = await stagingRedPass({ gh: async () => { throw new Error("boom"); }, repo: "o/r", staging: "staging" });
  assert.equal(bad.red, false);
});

test("release-PR checks on the staging sha (forge/release-gate, PR suite) are not staging red", async () => {
  const log = [{ sha: "e1".padEnd(40, "1"), subject: "feat: x (#5)", suites: [{ id: 1, head_branch: "staging" }, { id: 2, head_branch: "release/2026-12-10" }],
    checks: [{ ...run("Unit tests", "success"), suite: 1 }, { ...run("forge/release-gate", "failure"), suite: 2 }, { ...run("release-only", "failure"), suite: 2 }] }];
  const { gh, created } = fake(log);
  assert.equal((await stagingRedPass({ gh, repo: "o/r", staging: "staging" })).red, false);
  assert.equal(created.length, 0);
  const noSuites = [{ sha: "e2".padEnd(40, "2"), subject: "feat: y (#6)", checks: [run("forge/release-gate", "failure")] }];
  assert.equal((await stagingRedPass({ gh: fake(noSuites).gh, repo: "o/r", staging: "staging" })).red, false);
});

test("#7046: a green head's checks are re-read with backoff; a new, pending or turned head at once", async () => {
  const G = { sha: "d1".padEnd(40, "1"), subject: "chore: ok (#1)", checks: [run("Unit tests", "success")] }, log = [G];
  const f = fake(log), state = {}; let t = 0;
  const pass = () => stagingRedPass({ gh: f.gh, repo: "o/r", staging: "staging", state, now: () => t });
  const reads = () => f.calls.filter((c) => /check-runs/.test(c)).length;
  const at = [];
  for (; t <= 900_000; t += 60_000) { const n = reads(); assert.deepEqual(await pass(), { red: false }); if (reads() > n) at.push(t / 60_000); }
  assert.deepEqual(at, [0, 1, 3, 7, 12]);
  log.unshift({ sha: "d2".padEnd(40, "2"), subject: "fix: x (#2)", checks: [run("Unit tests", null, "in_progress")] });
  for (let i = 0; i < 3; i++) { const n = f.calls.filter((c) => c.includes(log[0].sha) && /check-runs/.test(c)).length; await pass(); assert.equal(f.calls.filter((c) => c.includes(log[0].sha) && /check-runs/.test(c)).length, n + 1); t += 60_000; }
  log[0].checks = [run("Unit tests", "failure")];
  const r = await pass(); assert.equal(r.red, true); assert.equal(r.pr, 2); assert.equal(f.created.length, 1);
});

test("#7046: a green commit that turns red is reported at its next re-read, and the filing never uses the polling reader", async () => {
  const c = { sha: "e1".padEnd(40, "1"), subject: "fix: y (#3)", checks: [run("Unit tests", "success")] };
  const f = fake([c]), p = fake([c]), state = {}; let t = 0;
  const pass = () => stagingRedPass({ gh: f.gh, read: p.gh, repo: "o/r", staging: "staging", state, now: () => t });
  await pass(); c.checks = [run("late suite", "failure")];
  t = 59_999; assert.equal((await pass()).red, false);
  t = 60_000; assert.equal((await pass()).red, true);
  assert.equal(f.created.length, 1); assert.ok(f.calls.every((x) => x.startsWith("issue"))); assert.ok(p.calls.every((x) => x.startsWith("api")));
});
