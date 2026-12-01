// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// GitHub API budget: per-lane call metering, conditional-REST reads, validated issue cache, rate-limit hold, close retry.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { homedir } from "node:os";
import { writeFileSync, symlinkSync, readFileSync, existsSync, utimesSync } from "node:fs";
import { classifyGh, makeGhMeter, makeBudgetedGh, makeRateState, defaultRateFile, ghCallsEvent } from "./gh-budget.mjs";
import { orchestrate } from "./orchestrate.mjs";
import { tmpDir } from "../tests/_tmp.mjs";

/** A tiny GitHub: GraphQL-backed `gh` commands and REST `gh api -i` with ETags; every call is logged. */
function fakeGithub() {
  const log = [];
  const db = { issue: { number: 7, title: "t", body: "b", state: "open", labels: [{ name: "workflow:building", node_id: "L1", color: "fff" }], comments: [{ id: "c1" }], v: 1 },
    pr: { number: 9, state: "open", mergeable: true, mergeable_state: "clean", merged: false, head: { ref: "feat/x", sha: "a".repeat(40), repo: { full_name: "o/r" } }, base: { ref: "staging", repo: { full_name: "o/r" } }, v: 1 },
    checks: [{ name: "build", status: "in_progress", conclusion: null }], checksV: 1, limitLeft: 5000 };
  const rest = (path, args) => {
    const etagOf = (v) => `W/"${path}-${v}"`;
    let v, body;
    if (/\/issues\/7$/.test(path)) { v = db.issue.v; body = { number: 7, title: db.issue.title, body: db.issue.body, state: db.issue.state, labels: db.issue.labels, updated_at: `t${v}`, created_at: "t0", html_url: "u" }; }
    else if (/\/pulls\/9$/.test(path)) { v = db.pr.v; body = { ...db.pr, html_url: "u" }; }
    else if (/check-runs/.test(path)) { v = db.checksV; body = { total_count: db.checks.length, check_runs: db.checks.map((c) => ({ ...c, details_url: "d" })) }; }
    else if (/\/status/.test(path)) { v = 1; body = { total_count: 0, statuses: [] }; }
    else throw new Error(`fake: no route ${path}`);
    const inm = args[args.indexOf("-H") + 1] ?? "";
    if (inm === `If-None-Match: ${etagOf(v)}`) throw Object.assign(new Error("Command failed: gh api"), { stderr: "gh: HTTP 304", stdout: `HTTP/2.0 304 Not Modified\netag: ${etagOf(v)}\n\n` });
    return `HTTP/2.0 200 OK\nEtag: ${etagOf(v)}\nX-Ratelimit-Resource: core\nX-Ratelimit-Remaining: ${db.limitLeft}\nX-Ratelimit-Limit: 5000\nX-Ratelimit-Reset: 9999999999\n\n${JSON.stringify(body)}`;
  };
  const gh = async (args) => {
    log.push(args.join(" "));
    const [g, v] = args;
    if (g === "api" && args[1] === "-i") return rest(args[2], args);
    if (g === "api" && args[1] === "rate_limit") return JSON.stringify({ resources: { graphql: { limit: 10000, remaining: 9000, reset: 9999999999 }, core: { limit: 5000, remaining: db.limitLeft, reset: 9999999999 } } });
    if (g === "issue" && v === "view") {
      const f = args[args.indexOf("--json") + 1].split(",");
      const all = { number: 7, title: db.issue.title, body: db.issue.body, state: db.issue.state.toUpperCase(), labels: db.issue.labels, comments: db.issue.comments, updatedAt: `t${db.issue.v}` };
      return JSON.stringify(Object.fromEntries(f.map((k) => [k, all[k]])));
    }
    if (g === "issue" && v === "comment") { db.issue.comments.push({ id: `c${db.issue.comments.length + 1}` }); db.issue.v++; return "ok"; }
    if (g === "pr" && v === "view") return JSON.stringify({ state: "OPEN", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", statusCheckRollup: [{ name: "build", conclusion: "" }] });
    if (g === "repo" && v === "view") return "staging\n";
    return "";
  };
  return { gh, log, db };
}
const graphqlCount = (log) => log.filter((l) => !/^api /.test(l)).length;
const IV = (f) => ["issue", "view", "7", "-R", "o/r", "--json", f];
const PV = (f) => ["pr", "view", "9", "-R", "o/r", "--json", f];

/** The call pattern of one lane (read sites in lean.mjs: initial issue read with comments, re-read, label/state reads, base-sync and merge polls, CI wait polls, repo default-branch reads). */
async function typicalLane(gh) {
  await gh(IV("number,title,body,state,comments,labels,updatedAt,createdAt"));
  for (let i = 0; i < 3; i++) await gh(IV("state,labels"));
  await gh(["repo", "view", "o/r", "--json", "defaultBranchRef", "-q", ".defaultBranchRef.name"]);
  await gh(["repo", "view", "o/r", "--json", "defaultBranchRef", "-q", ".defaultBranchRef.name"]);
  await gh(IV("number,title,body,state,comments,labels,updatedAt,createdAt")); // re-read before building: nothing changed
  for (let i = 0; i < 12; i++) await gh(PV("statusCheckRollup,headRefOid")); // CI wait
  for (let i = 0; i < 4; i++) await gh(PV("mergeable,mergeStateStatus")); // base-sync / policy-block / wait polls
  await gh(PV("state"));
  await gh(PV("baseRefName"));
  await gh(["issue", "comment", "7", "-R", "o/r", "--body", "FORGE:BUILDER"]);
  await gh(IV("number,title,body,state,comments,labels,updatedAt,createdAt")); // after our own comment: a real re-read
}

describe("classifyGh", () => {
  it("tells GraphQL-backed commands from REST ones", () => {
    assert.deepEqual(classifyGh(["issue", "view", "7"]), { kind: "issue.view", api: "graphql", read: true });
    assert.equal(classifyGh(["issue", "comment", "7"]).read, false);
    assert.equal(classifyGh(["pr", "checks", "9"]).api, "graphql");
    assert.deepEqual(classifyGh(["api", "-i", "repos/o/r/pulls/9"]), { kind: "api.repos/o/r/pulls/#", api: "rest", read: true });
    assert.equal(classifyGh(["api", "graphql", "-f", "query=query{}"]).api, "graphql");
    assert.equal(classifyGh(["run", "list"]).api, "rest");
  });
  it("meter counts by kind and API", async () => {
    const m = makeGhMeter(), gh = m.wrap(async () => "");
    await gh(["issue", "view", "1"]); await gh(["issue", "view", "1"]); await gh(["api", "repos/o/r/issues/1"]);
    const s = m.summary();
    assert.equal(s.total, 3); assert.equal(s.graphql, 2); assert.equal(s.rest, 1); assert.equal(s.by_kind["issue.view"], 2);
  });
});

describe("budgeted gh: call counts drop for a typical lane", () => {
  it("GraphQL calls per lane fall from 27 to 5 (first reads, our own comment, the re-read after it)", async () => {
    const before = fakeGithub();
    await typicalLane(before.gh);
    const after = fakeGithub();
    const budget = makeBudgetedGh(after.gh);
    const meter = makeGhMeter();
    await typicalLane(meter.wrap(budget));
    const b = graphqlCount(before.log), a = graphqlCount(after.log);
    assert.equal(b, 27, "baseline: every read is a GraphQL query");
    assert.ok(a <= 5, `budgeted lane made ${a} GraphQL calls`);
    assert.equal(meter.summary().total, 27, "the lane still made 27 calls");
    const ev = ghCallsEvent({ meter, budget });
    assert.equal(ev.event, "GH_CALLS");
    assert.equal(ev.network.graphql, a);
    assert.ok(ev.network.not_modified >= 15, "polls were answered by 304s");
    assert.ok(ev.network.rest_translated >= 20);
    process.stderr.write(`# typical lane: GraphQL ${b} -> ${a}; total gh calls ${before.log.length} -> ${after.log.length} (REST 304s ${ev.network.not_modified} are free against the core limit)\n`);
  });
  it("translated PR reads keep the gh JSON shape consumers read", async () => {
    const g = fakeGithub(), budget = makeBudgetedGh(g.gh);
    const j = JSON.parse(await budget(PV("state,mergeable,mergeStateStatus,baseRefName,headRefOid,mergeCommit,statusCheckRollup")));
    assert.equal(j.state, "OPEN"); assert.equal(j.mergeable, "MERGEABLE"); assert.equal(j.mergeStateStatus, "CLEAN");
    assert.equal(j.baseRefName, "staging"); assert.equal(j.headRefOid, "a".repeat(40)); assert.equal(j.mergeCommit, null);
    assert.deepEqual(j.statusCheckRollup.map((c) => [c.name, c.status, c.conclusion]), [["build", "IN_PROGRESS", ""]]);
    g.db.pr.mergeable = false; g.db.pr.mergeable_state = "dirty"; g.db.pr.v++;
    const k = JSON.parse(await budget(PV("mergeable,mergeStateStatus")));
    assert.deepEqual(k, { mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" });
    g.db.pr.merged = true; g.db.pr.merged_at = "x"; g.db.pr.merge_commit_sha = "b".repeat(40); g.db.pr.state = "closed"; g.db.pr.v++;
    const m = JSON.parse(await budget(PV("state,mergeCommit")));
    assert.deepEqual(m, { state: "MERGED", mergeCommit: { oid: "b".repeat(40) } });
    const i = JSON.parse(await budget(IV("state,labels,number")));
    assert.equal(i.state, "OPEN"); assert.equal(i.labels[0].name, "workflow:building");
  });
  it("comments and authors are never translated (App logins differ between GraphQL and REST)", async () => {
    const g = fakeGithub(), budget = makeBudgetedGh(g.gh);
    await budget(IV("comments")); await budget(IV("author,state"));
    assert.ok(g.log.filter((l) => /^issue view/.test(l)).length === 2, "both went to GraphQL");
  });
  it("an edit made outside the lane is seen (ETag changes), and our own write drops the cache", async () => {
    const g = fakeGithub(), budget = makeBudgetedGh(g.gh);
    const first = JSON.parse(await budget(IV("comments,state")));
    assert.equal(first.comments.length, 1);
    g.db.issue.comments.push({ id: "c9" }); g.db.issue.v++; // someone else commented
    assert.equal(JSON.parse(await budget(IV("comments,state"))).comments.length, 2);
    await budget(["issue", "comment", "7", "--body", "x"]);
    assert.equal(JSON.parse(await budget(IV("comments,state"))).comments.length, 3);
  });
  it("falls back to the plain call when REST cannot answer", async () => {
    const g = fakeGithub(); let first = true;
    const flaky = async (a, o) => { if (a[0] === "api" && first) { first = false; throw new Error("gh: HTTP 500"); } return g.gh(a, o); };
    const budget = makeBudgetedGh(flaky);
    assert.equal(JSON.parse(await budget(PV("state"))).state, "OPEN");
  });
});

describe("rate-limit backoff holds instead of erroring", () => {
  const rateFile = () => join(tmpDir("gh-rate-"), "rate.json");
  it("a rate-limit error waits for the reset and the call then succeeds", async () => {
    let t = 1_000_000_000_000; const sleeps = [];
    const file = rateFile();
    const g = fakeGithub();
    let limited = 2;
    const inner = async (a, o) => {
      if (a[0] === "api" && a[1] === "rate_limit") return JSON.stringify({ resources: { graphql: { limit: 10000, remaining: 0, reset: Math.floor(t / 1000) + 600 }, core: { limit: 5000, remaining: 4000, reset: Math.floor(t / 1000) + 600 } } });
      if (limited > 0 && a[0] === "issue") { limited--; throw Object.assign(new Error("gh: API rate limit exceeded for installation"), { stderr: "API rate limit exceeded" }); }
      return g.gh(a, o);
    };
    const rate = makeRateState({ file, now: () => t, gh: inner });
    const budget = makeBudgetedGh(inner, { rate, now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; } });
    const out = await budget(["issue", "close", "7", "-R", "o/r"]); // never throws
    assert.equal(out, "");
    assert.ok(sleeps.length >= 1 && sleeps[0] >= 600_000, `waited for the reset: ${sleeps}`);
    assert.equal(budget.stats().rate_waits >= 1, true);
  });
  it("a spent window holds the next call before it is sent", async () => {
    let t = 2_000_000_000_000; const sleeps = [], sent = [];
    const rate = makeRateState({ file: rateFile(), now: () => t });
    rate.note({ resource: "graphql", remaining: 3, limit: 10000, reset: Math.floor(t / 1000) + 120 });
    const budget = makeBudgetedGh(async (a) => { sent.push([t, a.join(" ")]); return "x"; }, { rate, now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; } });
    await budget(["issue", "view", "5", "--json", "title", "-q", ".title"]);
    assert.ok(sleeps[0] >= 120_000 && sent[0][0] >= 2_000_000_000_000 + 120_000, "not sent before the reset");
  });
  it("admission is held near the ceiling and released at the reset", () => {
    let t = 3_000_000_000_000;
    const rate = makeRateState({ file: rateFile(), now: () => t });
    rate.note({ resource: "graphql", remaining: 900, limit: 10000, reset: Math.floor(t / 1000) + 300 });
    const a = rate.admission();
    assert.equal(a.held, true); assert.match(a.reason, /graphql 900\/10000/);
    t += 301_000;
    assert.equal(rate.admission().held, false);
    rate.note({ resource: "graphql", remaining: 5000, limit: 10000, reset: Math.floor(t / 1000) + 3600 });
    assert.equal(rate.admission().held, false);
  });
  it("orchestrate holds admissions (no lane fails) while the budget is spent, then runs the lanes", async () => {
    let t = 1_000_000; const started = [], rows = []; let heldUntil = t + 30_000;
    const out = await orchestrate({ issues: [1, 2], parallel: 2, readBody: async () => "", now: () => t, pollMs: 1000,
      sleep: async (ms) => { t += Math.max(1, Number(ms) || 0); },
      ghRate: () => (t < heldUntil ? { held: true, reason: "graphql 10/10000 left", resetAt: heldUntil } : { held: false }),
      runOne: async (n) => { started.push([n, t]); t += 500; return { terminalReason: "merged", pr: n }; },
      decide: () => {}, onUpdate: (r) => rows.push(r) });
    assert.ok(started.length === 2 && started.every(([, at]) => at >= heldUntil), `lanes started at ${started.map((s) => s[1] - 1_000_000)}`);
    assert.equal(rows.filter((r) => r.outcome === "gh-rate-held").length, 1, "one row per episode");
    assert.ok(rows.some((r) => r.outcome === "gh-rate-resumed"));
    assert.ok(out.every((r) => r.outcome === "merged"));
  });
});

describe("close-failed retries with backoff", () => {
  it("a close that fails twice is retried and ends closed", async () => {
    let t = 1_000_000, tries = 0; const rows = [];
    const ac = new AbortController();
    await orchestrate({ issues: [3], parallel: 1, readBody: async () => "", now: () => t, pollMs: 1000, signal: ac.signal,
      sleep: async (ms) => { t += Math.max(1, Number(ms) || 0); },
      runOne: async () => ({ terminalReason: "merged", pr: 1, lane: "staging" }),
      reconcile: { everyMs: 1000, list: async () => { if (tries >= 3) ac.abort(); return []; }, closeIssue: async () => { tries++; if (tries < 3) throw new Error("API rate limit exceeded"); } },
      decide: () => {}, onUpdate: (r) => rows.push(r) });
    assert.equal(tries, 3);
    const o = rows.map((r) => r.outcome);
    assert.equal(o.filter((x) => x === "close-failed").length, 2);
    assert.ok(o.includes("closed"), `rows: ${o}`);
    assert.match(rows.find((r) => r.outcome === "close-failed").detail, /retrying in 30s/);
  });
  it("gives up after six attempts with a visible row", async () => {
    let t = 1_000_000, tries = 0; const rows = [];
    const ac = new AbortController();
    await orchestrate({ issues: [3], parallel: 1, readBody: async () => "", now: () => t, pollMs: 1000, signal: ac.signal,
      sleep: async (ms) => { t += Math.max(1, Number(ms) || 0); },
      runOne: async () => ({ terminalReason: "merged", pr: 1, lane: "staging" }),
      reconcile: { everyMs: 1000, list: async () => { if (tries >= 6) ac.abort(); return []; }, closeIssue: async () => { tries++; throw new Error("boom"); } },
      decide: () => {}, onUpdate: (r) => rows.push(r) });
    assert.equal(tries, 6);
    assert.match(rows.filter((r) => r.outcome === "close-failed").at(-1).detail, /gave up after 6 attempts/);
  });
});

describe("#6329 review findings", () => {
  const IV6 = (f) => ["issue", "view", "7", "--json", f, "-R", "o/r"];
  it("6329 issue ETag primed before read: a change between the read and the prime is not served stale", async () => {
    const g = fakeGithub();
    const gh = async (a, o) => {
      const out = await g.gh(a, o);
      if (a[0] === "issue" && a[1] === "view" && !g.db.changed) { g.db.changed = true; g.db.issue.comments.push({ id: "c9" }); g.db.issue.v++; } // lands right after the GraphQL read
      return out;
    };
    const budget = makeBudgetedGh(gh);
    assert.equal(JSON.parse(await budget(IV6("comments,state"))).comments.length, 1);
    assert.equal(JSON.parse(await budget(IV6("comments,state"))).comments.length, 2, "the next read sees the change");
  });
  it("6329 write during an in-flight read: the old answer is not cached", async () => {
    const g = fakeGithub();
    let release; const gate = new Promise((r) => { release = r; }); let held = false;
    const gh = async (a, o) => {
      const out = await g.gh(a, o);
      if (a[0] === "issue" && a[1] === "view" && !held) { held = true; await gate; }
      return out;
    };
    const budget = makeBudgetedGh(gh);
    const first = budget(IV6("comments,state"));
    await new Promise((r) => setTimeout(r, 10));
    await budget(["issue", "comment", "7", "-R", "o/r"]); // a write drops the caches while the read is in flight
    release(); await first;
    assert.equal(JSON.parse(await budget(IV6("comments,state"))).comments.length, 2);
  });
  const rf = () => join(tmpDir("gh-rate6329-"), "rate.json");
  it("6329 rate file default is under ~/.forge, not the tmpdir", () => {
    assert.equal(defaultRateFile({}), join(homedir(), ".forge", "gh-rate.json"));
    assert.equal(defaultRateFile({ FORGEDOCK_GH_RATE_FILE: "/x/y.json" }), "/x/y.json");
  });
  it("6329 rate file symlink: a symlinked file is neither read nor written through", { skip: process.platform === "win32" }, () => {
    const dir = tmpDir("gh-rate6329-link-"), target = join(dir, "target.json"), file = join(dir, "rate.json");
    writeFileSync(target, JSON.stringify({ heldUntil: 9e15, graphql: { remaining: 0, limit: 10000, reset: 9e9 } }));
    symlinkSync(target, file);
    const rate = makeRateState({ file, now: () => 1_000_000 });
    assert.deepEqual(rate.read(), {}, "not read through the link");
    rate.note({ resource: "graphql", remaining: 5, limit: 10000, reset: 2000 });
    assert.equal(JSON.parse(readFileSync(target, "utf8")).graphql.remaining, 0, "target untouched");
  });
  it("6329 rate file lock: a stale lock is broken, the merge persists and the lock is released", () => {
    const file = rf(); writeFileSync(`${file}.lock`, "");
    const old = new Date(Date.now() - 60_000); utimesSync(`${file}.lock`, old, old);
    const rate = makeRateState({ file });
    rate.note({ resource: "graphql", remaining: 7, limit: 10, reset: 1 });
    rate.note({ resource: "core", remaining: 8, limit: 10, reset: 1 });
    const s = rate.read(); assert.deepEqual([s.graphql.remaining, s.core.remaining], [7, 8]);
    assert.equal(existsSync(`${file}.lock`), false);
  });
  it("6329 heldUntil is clamped: an absurd hold does not freeze admission", () => {
    const t = 1_000_000_000_000, file = rf();
    const rate = makeRateState({ file, now: () => t });
    rate.note({ heldUntil: t + 10 * 86_400_000 });
    assert.ok(rate.read().heldUntil <= t + 70 * 60_000);
    writeFileSync(file, JSON.stringify({ heldUntil: t + 10 * 86_400_000 })); // a planted value
    assert.equal(rate.admission().held, false);
    assert.equal(rate.waitMs("graphql"), 0);
  });
});
