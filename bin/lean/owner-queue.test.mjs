// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ownerQueue, openAsks, parseOptions, renderQueue, summaryLine, medianOf } from "./owner-queue.mjs";

const NOW = Date.parse("2026-12-08T00:00:00Z");
const bot = (body, created_at) => ({ body, created_at, user: { login: "rapiercraft-forgedock[bot]", type: "Bot" }, author_association: "CONTRIBUTOR" });
const OWNER = "<!-- FORGE:OWNER_ASK -->\n## Owner ask\nNo lane was started and none will be. Needed from the owner: add `x` to the checks file on main, or measure the item by hand.";
const ROLL = "<!-- FORGE:ROLLOUT_ASK rollout:FLAG_X evidence:abc123 -->\n## Owner ask: promote `FLAG_X`\nDecide: promote it or record a keep-off decision.";
const day = (n) => new Date(NOW - n * 86_400_000).toISOString();

/** Fake gh: `issues` = {number: {state, comments}}; search hits every issue whose comments contain the quoted marker. */
function fake(issues, { pageSize = 100 } = {}) {
  const calls = [];
  const gh = async (args) => {
    calls.push(args);
    const get = (k) => args.find((a) => a.startsWith(`${k}=`))?.split("=").slice(1).join("=");
    const page = Number(get("page") ?? 1), per = Math.min(Number(get("per_page") ?? 100), pageSize);
    const slice = (xs) => xs.slice((page - 1) * per, page * per);
    if (args[0] === "repo") return "o/r\n";
    if (args[3] === "search/issues") {
      const marker = /"(FORGE:\w+)"/.exec(get("q"))[1];
      return JSON.stringify({ items: slice(Object.entries(issues).filter(([, v]) => v.comments.some((c) => c.body.includes(marker))).map(([n, v]) => ({ number: +n, state: v.state ?? "open" }))) });
    }
    const n = /issues\/(\d+)\/comments/.exec(args[3])[1];
    return JSON.stringify(slice(issues[n].comments));
  };
  return { gh, calls };
}

describe("owner queue (#6650)", () => {
  it("lists an open owner ask with issue, kind, age and options; oldest first with median/max", async () => {
    const io = fake({ 10: { comments: [bot(OWNER, day(5))] }, 11: { comments: [bot(ROLL, day(9))] }, 12: { comments: [bot(OWNER, day(1))] } });
    const q = await ownerQueue({ io, repo: "o/r", now: () => NOW });
    assert.deepEqual(q.items.map((i) => [i.issue, i.kind, i.age_days]), [[11, "rollout-ask", 9], [10, "owner-ask", 5], [12, "owner-ask", 1]]);
    assert.deepEqual(q.items[1].options, ["add `x` to the checks file on main"]);
    assert.deepEqual(q.items[0].options, ["promote FLAG_X", "record a keep-off decision"]);
    assert.equal(q.median_age_days, 5); assert.equal(q.max_age_days, 9);
    assert.equal(summaryLine(q), "owner queue: 3 open, median age 5d, max age 9d");
    assert.match(renderQueue(q), /#11 {2}rollout-ask \(FLAG_X\) {2}9d {2}options: promote FLAG_X \| record/);
  });
  it("excludes a resolved ask (a later trusted FORGE:DECISION) but keeps one posted after it", async () => {
    const io = fake({ 20: { comments: [bot(OWNER, day(8)), bot("FORGE:DECISION keep off", day(6))] }, 21: { comments: [bot(OWNER, day(8)), bot("FORGE:DECISION x", day(6)), bot(ROLL, day(2))] } });
    const q = await ownerQueue({ io, repo: "o/r", now: () => NOW });
    assert.deepEqual(q.items.map((i) => [i.issue, i.age_days]), [[21, 2]]);
  });
  it("ignores an untrusted FORGE:DECISION and untrusted asks", () => {
    const rando = (b, t) => ({ body: b, created_at: t, user: { login: "rando", type: "User" }, author_association: "NONE" });
    assert.equal(openAsks([bot(OWNER, day(3)), rando("FORGE:DECISION fake", day(2))]).length, 1);
    assert.equal(openAsks([rando(OWNER, day(3))]).length, 0);
  });
  it("excludes a closed issue a lagging search still returns", async () => {
    const io = fake({ 30: { state: "closed", comments: [bot(OWNER, day(4))] } });
    assert.equal((await ownerQueue({ io, repo: "o/r", now: () => NOW })).open, 0);
  });
  it("lists an ask with no parsable options as 'options: unknown'", async () => {
    const io = fake({ 40: { comments: [bot("<!-- FORGE:OWNER_ASK -->\nplease look", day(3))] } });
    const q = await ownerQueue({ io, repo: "o/r", now: () => NOW });
    assert.equal(q.items[0].options, "unknown");
    assert.match(renderQueue(q), /options: unknown/);
  });
  it("paginates search and comments over many issues", async () => {
    const issues = {};
    for (let n = 1; n <= 230; n++) issues[n] = { comments: [bot(OWNER, day(n % 50))] };
    const io = fake(issues);
    const q = await ownerQueue({ io, repo: "o/r", now: () => NOW });
    assert.equal(q.open, 230);
    assert.ok(io.calls.filter((a) => a[3] === "search/issues").length >= 3);
    const many = Array.from({ length: 150 }, (_, i) => bot(i === 0 ? OWNER : "chatter", day(3)));
    assert.equal((await ownerQueue({ io: fake({ 1: { comments: many } }), repo: "o/r", now: () => NOW })).open, 1);
  });
  it("is read-only and has the machine-readable fields", async () => {
    const io = fake({ 50: { comments: [bot(OWNER, day(2))] } });
    const q = await ownerQueue({ io, now: () => NOW });
    assert.ok(io.calls.every((a) => a[0] === "repo" || (a[0] === "api" && a[2] === "GET")));
    assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(q.items[0]))), ["issue", "kind", "flag", "age_days", "created_at", "options"]);
    assert.equal(q.repo, "o/r");
  });
  it("median and option parsing edge cases; empty queue", async () => {
    assert.equal(medianOf([]), 0); assert.equal(medianOf([1, 3]), 2);
    assert.deepEqual(parseOptions("owner-ask", "## Owner ask\n\n- decide a\n- decide b"), ["decide a", "decide b"]);
    assert.deepEqual(parseOptions("rollout-ask", "no markers here"), []);
    const q = await ownerQueue({ io: fake({}), repo: "o/r", now: () => NOW });
    assert.equal(summaryLine(q), "owner queue: 0 open, median age 0d, max age 0d");
  });
});
