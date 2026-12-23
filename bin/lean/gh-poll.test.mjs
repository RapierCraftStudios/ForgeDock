// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #7046: the scheduler's polling reads: shared cache, updatedAt check, backoff, base sha, and a replay of the traced 10 minutes.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { makePollGh, makePollStore, makeBaseSha, readerStamp, backoff, POLL_TTL_MS, POLL_MAX_AGE_MS, BACKOFF_BASE_MS, BACKOFF_CAP_MS, STALE_MAX_MS, BASE_SHA_TTL_MS } from "./gh-poll.mjs";
import { makeBudgetedGh } from "./gh-budget.mjs";
import { makeGhReader } from "./gh-reader.mjs";
import { makeClaimCheck } from "./claimed.mjs";
import { satisfiedDepsOf, trackerLineTicked } from "./orchestrate.mjs";

const T0 = Date.parse("2026-01-01T12:00:00Z");
const OLD = "2026-01-01T10:00:00Z", NEW = "2026-01-01T11:00:00Z";
const LIST = ["pr", "list", "-R", "o/r", "--state", "open", "--json", "number"];
const VIEW = ["issue", "view", "7", "-R", "o/r", "--json", "comments"];
const setup = (o = {}) => {
  const w = { t: T0, calls: [], answer: () => "[]", stamp: OLD, store: makePollStore() };
  w.gh = async (a, opts) => { w.calls.push(a.join(" ")); return w.answer(a, opts); };
  w.make = (x = {}) => makePollGh({ gh: w.gh, repo: "o/r", store: w.store, now: () => w.t, updatedAt: async () => w.stamp, ...o, ...x });
  return w;
};

describe("polling reads: shared cache (#7046)", () => {
  it("two batches asking the same question start one gh until the TTL ends; another cwd or argument is another question", async () => {
    const w = setup(), a = w.make(), b = w.make();
    w.answer = () => `[${w.calls.length}]`;
    assert.equal(await a(LIST), "[1]"); assert.equal(await b(LIST), "[1]");
    w.t += POLL_TTL_MS - 1; assert.equal(await b(LIST), "[1]");
    assert.equal(w.calls.length, 1);
    assert.equal(await a(LIST, { cwd: "/other" }), "[2]"); assert.equal(await a([...LIST, "--limit", "5"]), "[3]");
    w.t += 1; assert.equal(await b(LIST), "[4]");
  });
  it("concurrent identical reads share one process", async () => {
    const w = setup(); let go;
    w.answer = () => new Promise((r) => { go = () => r("[9]"); });
    const both = Promise.all([w.make()(LIST), w.make()(LIST)]);
    await new Promise((r) => setImmediate(r)); go();
    assert.deepEqual(await both, ["[9]", "[9]"]); assert.equal(w.calls.length, 1);
  });
  it("a write reaches GitHub and drops the cache; a read that began before the write is not kept", async () => {
    const w = setup(), gh = w.make(); let go;
    await gh(LIST); await gh(["issue", "comment", "7", "-R", "o/r", "--body", "x"]); await gh(LIST);
    assert.equal(w.calls.length, 3);
    w.t += POLL_TTL_MS; w.answer = (a) => (a[1] === "list" ? new Promise((r) => { go = () => r("[old]"); }) : "");
    const slow = gh(LIST); await new Promise((r) => setImmediate(r));
    await gh(["issue", "close", "7", "-R", "o/r"]); go(); assert.equal(await slow, "[old]");
    w.answer = () => "[new]"; assert.equal(await gh(LIST), "[new]");
  });
});

describe("polling reads: an issue is read again only when it changed (#7046)", () => {
  it("served while updatedAt stands, read when it moves or the maximum age passes", async () => {
    const w = setup(), gh = w.make();
    w.answer = () => `{"v":${w.calls.length}}`;
    for (let m = 0; m < 29; m++) { assert.equal(await gh(VIEW), '{"v":1}'); w.t += 60_000; }
    w.stamp = NEW; assert.equal(await gh(VIEW), '{"v":2}'); assert.equal(await gh(VIEW), '{"v":2}');
    w.t += POLL_MAX_AGE_MS; assert.equal(await gh(VIEW), '{"v":3}');
  });
  it("a moved updatedAt is never answered from the TTL", async () => {
    const w = setup(), gh = w.make();
    await gh(VIEW); w.stamp = NEW; w.t += 1; await gh(VIEW);
    assert.equal(w.calls.length, 2);
  });
  it("a stamp from the last seconds is not trusted: a second change in that second would look the same", async () => {
    const w = setup(), gh = w.make();
    w.stamp = new Date(w.t - 1000).toISOString(); await gh(VIEW); w.t += 10_000; await gh(VIEW); await gh(VIEW);
    assert.equal(w.calls.length, 2);
  });
  it("an old reader entry (failed refresh, spent budget) is unknown, not unchanged", async () => {
    let t = 0, down = false;
    const raw = async (a) => { if (down) throw new Error("graphql down"); return JSON.stringify({ data: { repository: Object.fromEntries([...a.join(" ").matchAll(/i(\d+):issue/g)].map((m) => [`i${m[1]}`, { state: "OPEN", updatedAt: OLD }])) } }); };
    const stamp = readerStamp(makeGhReader({ gh: raw, repo: "o/r", now: () => t }), { now: () => t });
    assert.equal(await stamp(7), OLD); down = true; t = 29_999; assert.equal(await stamp(7), OLD); t = 30_000; assert.equal(await stamp(7), null);
  });
  it("an unknown updatedAt falls back to the TTL; jq views and other repos are plain reads", async () => {
    const w = setup(), gh = w.make({ updatedAt: async () => { throw new Error("offline"); } });
    await gh(VIEW); await gh(VIEW); w.t += POLL_TTL_MS; await gh(VIEW);
    assert.equal(w.calls.length, 2);
    let asked = 0; const g2 = w.make({ updatedAt: async () => { asked++; return OLD; } });
    await g2([...VIEW, "--jq", ".comments"]); await g2(["issue", "view", "7", "-R", "x/y", "--json", "comments"]);
    assert.equal(asked, 0);
  });
});

describe("polling reads: backoff (#7046)", () => {
  it("a rate-limit hold serves the last value and starts nothing, up to the stale limit", async () => {
    let held = false; const w = setup({ admission: () => ({ held }) }), gh = w.make();
    await gh(LIST); held = true;
    for (let m = 0; m < 60; m++) { w.t += 60_000; assert.equal(await gh(LIST), "[]"); }
    assert.equal(w.calls.length, 1);
    w.t = T0 + STALE_MAX_MS; await gh(LIST); assert.equal(w.calls.length, 2);
  });
  it("an issue known to have changed is never answered from the old value, held or failing", async () => {
    let held = false; const w = setup({ admission: () => ({ held }) }), gh = w.make();
    await gh(VIEW); held = true; w.stamp = NEW; w.answer = () => "new"; assert.equal(await gh(VIEW), "new");
    w.stamp = "2026-01-01T11:30:00Z"; w.answer = () => { throw new Error("HTTP 502"); };
    await assert.rejects(gh(VIEW), /502/); await assert.rejects(gh(VIEW), /502/); assert.equal(w.calls.length, 3);
    w.stamp = NEW; assert.equal(await gh(VIEW), "new");
  });
  it("a failing read is retried at growing intervals and the reset is at the first success", async () => {
    const w = setup(), gh = w.make(); let down = true;
    w.answer = () => { if (down) throw new Error("API rate limit exceeded"); return "[1]"; };
    const tried = [];
    for (let s = 0; s < 1200; s += 10) { const n = w.calls.length; await assert.rejects(gh(LIST), /rate limit/); if (w.calls.length > n) tried.push(s); w.t += 10_000; }
    assert.deepEqual(tried, [0, 30, 90, 210, 450, 750, 1050]);
    down = false; w.t += BACKOFF_CAP_MS; assert.equal(await gh(LIST), "[1]"); assert.equal(w.store.fails.size, 0);
    down = true; w.t += POLL_TTL_MS; assert.equal(await gh(LIST), "[1]", "the last good value stands in for a failed read");
    const n = w.calls.length; w.t += BACKOFF_BASE_MS - 1; await gh(LIST); assert.equal(w.calls.length, n);
    w.t += 1; await gh(LIST); assert.equal(w.calls.length, n + 1);
    assert.equal(backoff(99), BACKOFF_CAP_MS);
  });
});

describe("base sha (#7046)", () => {
  const A = "a".repeat(40), B = "b".repeat(40);
  const world = () => {
    const w = { t: 0, head: A, calls: [], down: false, fetchFails: false, store: new Map() };
    w.git = async (a) => {
      w.calls.push(a[0]);
      if (a[0] === "rev-parse") return "local";
      if (w.down || (a[0] === "fetch" && w.fetchFails)) throw new Error("unable to access");
      return a[0] === "ls-remote" ? `${w.head}\trefs/heads/dev\n` : "";
    };
    w.make = () => makeBaseSha({ git: w.git, cwd: "/r", ref: "dev", store: w.store, now: () => w.t });
    w.count = (c) => w.calls.filter((x) => x === c).length;
    return w;
  };
  it("one ls-remote a minute across callers, one fetch per new sha", async () => {
    const w = world(), a = w.make(), b = w.make();
    assert.deepEqual(await Promise.all([a(), b()]), [A, A]);
    for (; w.t < 600_000; w.t += 16_000) assert.equal(await a(), A);
    assert.ok(w.count("ls-remote") <= 10, String(w.count("ls-remote"))); assert.equal(w.count("fetch"), 1);
    w.head = B; w.t += BASE_SHA_TTL_MS; assert.equal(await b(), B); assert.equal(w.count("fetch"), 2);
  });
  it("offline: the local ref, and the remote is asked with backoff; a failed fetch is retried", async () => {
    const w = world(), sha = w.make(); w.down = true;
    for (; w.t < 600_000; w.t += 10_000) assert.equal(await sha(), "local");
    assert.equal(w.count("ls-remote"), 5);
    w.down = false; w.fetchFails = true; w.t += BACKOFF_CAP_MS; assert.equal(await sha(), A);
    w.fetchFails = false; const n = w.count("fetch"); w.t += BASE_SHA_TTL_MS; await sha(); assert.equal(w.count("fetch"), n + 1);
  });
});

describe("replay of the traced 10 minutes (#7046)", () => {
  // The traced batch: 7 runtime dependency pairs and 3 claimed issues, one pass every 67 s, through the real gh-budget runner and reader.
  const PAIRS = [[1, 11], [2, 12], [3, 13], [4, 14], [5, 15], [6, 16], [7, 17]], CLAIMED = [21, 22, 23];
  const replay = async (shared, onPass = () => {}) => {
    const w = { t: T0, calls: [], posted: 0, updated: {}, satisfied: false, seen: [] };
    const raw = async (args) => {
      const s = args.join(" "); w.calls.push(s);
      if (args[1] === "graphql") return JSON.stringify({ data: { repository: Object.fromEntries([...s.matchAll(/i(\d+):issue/g)].map((m) => [`i${m[1]}`, { state: "OPEN", updatedAt: w.updated[m[1]] ?? OLD, labels: { nodes: [] }, comments: { totalCount: 1 } }])) } });
      if (args[1] === "-i") {
        const n = /issues\/(\d+)/.exec(s)[1], etag = `W/"${w.updated[n] ?? OLD}"`;
        if (s.includes(etag)) throw Object.assign(new Error("gh: HTTP 304"), { stderr: "gh: HTTP 304" });
        return `HTTP/2.0 200 OK\r\netag: ${etag}\r\n\r\n${JSON.stringify({ number: Number(n), state: "open", body: "- [ ] x", updated_at: w.updated[n] ?? OLD, labels: [] })}`;
      }
      if (args[0] === "pr") return JSON.stringify(CLAIMED.map((n) => ({ number: 100 + n, title: "x", body: `fixes #${n}`, headRefName: "hand/x", closingIssuesReferences: [] })));
      if (args[1] === "comment") { w.posted++; return ""; }
      const n = Number(args[2]);
      return JSON.stringify({ comments: CLAIMED.includes(n) ? [{ body: `<!-- FORGE:CLAIMED pr=${100 + n} -->` }] : w.satisfied && n === 1 ? [{ body: "<!-- FORGE:DEPENDENCY -->\n## Dependency satisfied\n#11" }] : [] });
    };
    const now = () => w.t, budgeted = makeBudgetedGh(raw, { now }), reader = makeGhReader({ gh: raw, repo: "o/r", now });
    const gh = shared ? makePollGh({ gh: budgeted, repo: "o/r", updatedAt: readerStamp(reader, { now }), store: makePollStore(), now }) : budgeted;
    const claims = makeClaimCheck({ gh, repo: "o/r" }), held = [];
    for (let p = 0; p < 9; p++, w.t += 67_000) {
      onPass(p, w);
      await reader.withLabel("blocked", [...PAIRS.flat(), ...CLAIMED]);
      held.push([...(await claims(CLAIMED)).keys()]);
      const sat = [];
      for (const [n, d] of PAIRS) {
        if (satisfiedDepsOf(JSON.parse(await gh(["issue", "view", String(n), "-R", "o/r", "--json", "comments"])).comments).includes(d)) sat.push(n);
        if (trackerLineTicked(JSON.parse(await gh(["issue", "view", String(d), "-R", "o/r", "--json", "body"])).body, "x", n)) sat.push(d);
      }
      w.seen.push(sat);
    }
    return { w, held };
  };
  it("the same answers from less than a quarter of the gh starts", async () => {
    const before = await replay(false), after = await replay(true);
    assert.deepEqual(after.held, before.held); assert.deepEqual(after.w.seen, before.w.seen); assert.equal(after.w.posted, 0);
    console.log(`replay: gh starts ${before.w.calls.length} -> ${after.w.calls.length}`);
    assert.ok(after.w.calls.length * 4 < before.w.calls.length, `${before.w.calls.length} -> ${after.w.calls.length}`);
  });
  it("the saving lasts: 5 hours of polls 40 s after the blocked poll read an unchanged issue only at the maximum age", async () => {
    let t = T0, views = 0; const now = () => t;
    const raw = async (a) => (a[1] === "graphql" ? JSON.stringify({ data: { repository: { i7: { state: "OPEN", updatedAt: OLD } } } }) : (views++, "{}"));
    const reader = makeGhReader({ gh: raw, repo: "o/r", now }), gh = makePollGh({ gh: raw, repo: "o/r", updatedAt: readerStamp(reader, { now }), store: makePollStore(), now });
    reader.beginPass();
    for (let m = 0; m < 300; m++) { await reader.withLabel("blocked", [7]); t += 40_000; await gh(VIEW); t += 20_000; }
    assert.equal(views, 10);
  });
  it("a dependency satisfied in the middle is seen in the same pass as before", async () => {
    const change = (p, w) => { if (p === 5) { w.satisfied = true; w.updated[1] = NEW; } };
    const before = await replay(false, change), after = await replay(true, change);
    assert.deepEqual(after.w.seen, before.w.seen); assert.deepEqual(after.w.seen[5], [1]); assert.deepEqual(after.w.seen[4], []);
  });
});
