// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6238: the shared dedupe helper for engine-filed issues.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { findFiledIssuesStrict, findFiledIssues, ensureFiledIssue, resetEngineLogin, plainToken, parseWaiters, withWaiters, updateWaiters } from "./filed-issue.mjs";

const tracker = (author = { login: "forge-bot", is_bot: true }) => {
  const issues = [], comments = [], assoc = {};
  const ghc = async (a) => {
    const n = Number(a[2]);
    if (a[0] === "api" && a[1] === "user") return author.login;
    if (a[0] === "api") return String(assoc[Number(/issues\/(\d+)/.exec(a[1])?.[1])] ?? "NONE");
    if (a[1] === "list") return JSON.stringify(issues);
    if (a[1] === "create") { issues.push({ number: issues.length + 1, state: "OPEN", closedAt: null, author, body: a[a.indexOf("--body") + 1] }); return `https://x/issues/${issues.length}`; }
    if (a[1] === "reopen") { issues.find((i) => i.number === n).state = "OPEN"; return ""; }
    if (a[1] === "comment") { comments.push({ body: a[a.indexOf("--body") + 1] }); return ""; }
    if (a[1] === "view") return JSON.stringify({ state: issues.find((i) => i.number === n).state, body: issues.find((i) => i.number === n).body, comments });
    if (a[1] === "edit") { issues.find((i) => i.number === n).body = a[a.indexOf("--body") + 1]; return ""; }
    return "";
  };
  return { issues, comments, assoc, ghc };
};
const KEY = "<!-- FORGE:ENVSIG abc.123 -->";
const call = (t, extra = {}) => ensureFiledIssue({ ghc: t.ghc, repo: "o/r", key: KEY, title: "t", body: `b\n${KEY}`, ...extra });

describe("#6238 ensureFiledIssue", () => {
  it("plainToken is alphanumeric only", () => assert.equal(plainToken(KEY), "FORGEENVSIGabc123"));
  it("N identical calls with a search that ignores markers create one issue", async () => {
    const t = tracker();
    const nos = [await call(t), await call(t), await call(t)];
    assert.deepEqual(nos, [1, 1, 1]);
    assert.equal(t.issues.length, 1);
  });
  it("a body without the exact marker is not a match", async () => {
    const t = tracker();
    t.issues.push({ number: 7, state: "OPEN", body: "<!-- FORGE:ENVSIG abc -->" });
    assert.equal(await call(t), 2);
  });
  it("a recently closed match is reopened; an old closure files a new issue", async () => {
    const t = tracker();
    await call(t);
    t.issues[0].state = "CLOSED"; t.issues[0].closedAt = new Date().toISOString();
    assert.equal(await call(t), 1);
    assert.equal(t.issues[0].state, "OPEN");
    t.issues[0].state = "CLOSED"; t.issues[0].closedAt = "2020-01-01T00:00:00Z";
    assert.equal(await call(t), 2);
  });
  it("untrusted author marker issue is ignored", async () => {
    const t = tracker();
    t.issues.push({ number: 7, state: "CLOSED", closedAt: new Date().toISOString(), author: { login: "rando", is_bot: false }, body: `x\n${KEY}` });
    t.assoc[7] = "NONE";
    assert.equal(await call(t), 2);
    assert.equal(t.issues[0].state, "CLOSED");
    assert.equal(t.issues[0].body, `x\n${KEY}`);
    assert.equal(t.comments.length, 0);
    assert.equal((await call(t, { occurrence: "o" })), 2);
  });
  it("an owner- or bot-authored marker issue is still deduped", async () => {
    const t = tracker();
    t.issues.push({ number: 7, state: "OPEN", author: { login: "alice", is_bot: false }, body: `x\n${KEY}` });
    t.assoc[7] = "OWNER";
    assert.equal(await call(t), 7);
    t.issues.push({ number: 9, state: "OPEN", author: { login: "bot", is_bot: true }, body: "<!-- FORGE:OTHER -->" });
    assert.equal(await call(t, { key: "<!-- FORGE:OTHER -->", body: "<!-- FORGE:OTHER -->" }), 9);
  });
  it("an association that cannot be read is untrusted", async () => {
    const t = tracker();
    t.issues.push({ number: 7, state: "OPEN", author: { login: "alice" }, body: `x\n${KEY}` });
    const ghc = (a) => (a[0] === "api" ? Promise.reject(new Error("x")) : t.ghc(a));
    assert.equal(await ensureFiledIssue({ ghc, repo: "o/r", key: KEY, title: "t", body: `b\n${KEY}` }), 2);
  });
  it("machine-user author is deduped under concurrent filers", async () => {
    resetEngineLogin();
    const t = tracker({ login: "rapiercraft-forgedock", is_bot: false }); // association NONE: only the engine login makes it trusted
    const nos = await Promise.all([call(t), call(t), call(t)]);
    assert.deepEqual(nos, [1, 1, 1]);
    assert.equal(t.issues.length, 1);
    assert.equal(await call(t), 1, "a later call finds the engine's own issue");
    resetEngineLogin();
  });
  it("a copy filed by another process is closed in favour of the lowest open number", async () => {
    resetEngineLogin();
    const t = tracker({ login: "bot", is_bot: true });
    const closed = [];
    const ghc = async (a) => {
      if (a[1] === "create") t.issues.push({ number: t.issues.length + 1, state: "OPEN", author: { login: "bot", is_bot: true }, body: `b\n${KEY}` }); // the other process files between our find and create
      if (a[1] === "close") { closed.push(Number(a[2])); return ""; }
      return t.ghc(a);
    };
    assert.equal(await ensureFiledIssue({ ghc, repo: "o/r", key: KEY, title: "t", body: `b\n${KEY}` }), 1);
    assert.deepEqual(closed, [2]);
    resetEngineLogin();
  });
  it("an occurrence is appended once", async () => {
    const t = tracker();
    await call(t, { occurrence: "seen in #5" });
    await call(t, { occurrence: "seen in #5" });
    await call(t, { occurrence: "seen in #5" });
    assert.equal(t.comments.length, 1);
  });
});

describe("#6238 waiter list", () => {
  it("renders, parses, adds and removes waiters", async () => {
    assert.equal(parseWaiters("no block"), null);
    const b = withWaiters(`x\n${KEY}`, [2, 1, 2]);
    assert.deepEqual(parseWaiters(b), [1, 2]);
    assert.deepEqual(parseWaiters(withWaiters(b, [3])), [3]);
    const t = tracker();
    t.issues.push({ number: 1, state: "OPEN", body: b });
    assert.deepEqual((await updateWaiters({ ghc: t.ghc, repo: "o/r", number: 1, add: [3] })).waiters, [1, 2, 3]);
    const r = await updateWaiters({ ghc: t.ghc, repo: "o/r", number: 1, remove: [1, 2, 3] });
    assert.deepEqual(r.waiters, []);
    assert.deepEqual(parseWaiters(t.issues[0].body), []);
  });
});

describe("#6261 concurrency", () => {
  const slow = (t) => async (a) => { await new Promise((r) => setImmediate(r)); return t.ghc(a); };
  it("#6261 concurrent releases keep every update", async () => {
    const t = tracker();
    t.issues.push({ number: 1, state: "OPEN", body: withWaiters(`x\n${KEY}`, [1, 2, 3]) });
    const ghc = slow(t);
    await Promise.all([1, 2].map((n) => updateWaiters({ ghc, repo: "o/r", number: 1, remove: [n] })));
    assert.deepEqual(parseWaiters(t.issues[0].body), [3]);
  });
  it("#6261 read-back re-applies a clobbered write", async () => {
    const t = tracker();
    t.issues.push({ number: 1, state: "OPEN", body: withWaiters(`x\n${KEY}`, [1]) });
    let clobbered = false;
    const ghc = async (a) => {
      const out = await t.ghc(a);
      if (a[1] === "edit" && !clobbered) { clobbered = true; t.issues[0].body = withWaiters(t.issues[0].body, [1]); }
      return out;
    };
    await updateWaiters({ ghc, repo: "o/r", number: 1, add: [2] });
    assert.deepEqual(parseWaiters(t.issues[0].body), [1, 2]);
  });
  it("#6261 concurrent ensure files one issue", async () => {
    const t = tracker();
    const ghc = slow(t);
    const nos = await Promise.all([1, 2, 3].map(() => ensureFiledIssue({ ghc, repo: "o/r", key: KEY, title: "t", body: `b\n${KEY}` })));
    assert.deepEqual(nos, [1, 1, 1]);
    assert.equal(t.issues.length, 1);
  });
});

describe("#6569 strict lookup", () => {
  it("throws on gh failure while the soft lookup returns empty", async () => {
    const ghc = async () => { throw new Error("rate limited"); };
    await assert.rejects(findFiledIssuesStrict({ ghc, repo: "o/r", key: "<!-- K -->" }));
    assert.deepEqual(await findFiledIssues({ ghc, repo: "o/r", key: "<!-- K -->" }), []);
  });
});
