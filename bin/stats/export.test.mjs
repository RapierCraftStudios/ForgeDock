// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { tmpDir } from "../tests/_tmp.mjs";
import { buildExport, writeExport, EXPORT_SCHEMA_VERSION, EXPORT_TABLES } from "./export.mjs";
import { runStats } from "./index.mjs";

const D = 86400000;
const T0 = Date.parse("2026-01-01T00:00:00Z");
const NOW = T0 + 40 * D;
const telemetry = (issue, version) => ({
  body: "<!-- FORGE:TELEMETRY v1 -->\n```jsonl\n" + [
    { v: 1, ts: "2026-01-02T00:00:00Z", ...(version ? { forge_version: version } : {}), repo: "o/r", issue, run: `r${issue}`, event: "phase_attempt", phase: "implement", eid: `a${issue}`, output_tokens: 10, cost_usd_delta: 1 },
    { v: 1, ts: "2026-01-02T01:00:00Z", repo: "o/r", issue, run: `r${issue}`, event: "run_terminal", reason: "merged", eid: `b${issue}` },
  ].map((x) => JSON.stringify(x)).join("\n") + "\n```", authorAssociation: "OWNER", author: { login: "alice", __typename: "User" },
});

/** A fake GraphQL gh: a created window holding more than 1000 items reports so, an item exists per day; REST/list calls 422. */
function fakeGh({ perDay = 1, days = 40, comments = {} } = {}) {
  const calls = { search: 0, rest: 0 };
  const gh = (args) => {
    if (args[0] !== "api" || args[1] !== "graphql") { calls.rest++; throw new Error("HTTP 422: pagination beyond page 300"); }
    const get = (k) => { const i = args.findIndex((a) => a.startsWith(`${k}=`)); return i < 0 ? null : args[i].slice(k.length + 1); };
    const query = get("query");
    if (query.includes("releases(")) return JSON.stringify({ data: { repository: { releases: { pageInfo: { hasNextPage: false }, nodes: [{ tagName: "v1.2.0", name: "Rel", createdAt: "2026-01-10T00:00:00Z", publishedAt: "2026-01-10T00:00:00Z" }] } } } });
    if (query.includes("node(id:")) return JSON.stringify({ data: { node: { comments: { pageInfo: { hasNextPage: false }, nodes: [] } } } });
    calls.search++;
    const q = get("q"), isPr = q.includes("is:pr");
    const [a, b] = /created:(\S+)\.\.(\S+)/.exec(q).slice(1).map(Date.parse);
    const all = [];
    for (let d = 0; d < days; d++) for (let k = 0; k < perDay; k++) {
      const t = T0 + d * D + k * 1000;
      if (t >= a && t <= b) all.push(t);
    }
    const after = Number(get("after") ?? 0);
    const page = all.slice(after, after + 100);
    const nodes = page.map((t) => {
      const n = Math.round((t - T0) / 1000) + 1 + (isPr ? 100000 : 0);
      const base = { __typename: isPr ? "PullRequest" : "Issue", id: `id${n}`, number: n, createdAt: new Date(t).toISOString(), closedAt: null, title: "SECRET TITLE", body: "SECRET BODY", author: { login: "bob" }, state: "OPEN",
        comments: { pageInfo: { hasNextPage: false }, nodes: comments[n] ? [comments[n]] : [] } };
      return isPr ? { ...base, mergedAt: null, baseRefName: "main", headRefName: "h", additions: 1, deletions: 2, changedFiles: 3, closingIssuesReferences: { nodes: [{ number: 5 }] } } : { ...base, stateReason: null, labels: { nodes: [{ name: "bug" }] } };
    });
    // GitHub reports the full count but serves 1000 at most
    return JSON.stringify({ data: { search: { issueCount: all.length, pageInfo: { hasNextPage: after + 100 < Math.min(all.length, 1000), endCursor: String(after + 100) }, nodes } } });
  };
  return { gh, calls };
}

describe("buildExport", () => {
  it("R1: a window over the 1000 cap is split and every item arrives, with no REST listing", async () => {
    const { gh, calls } = fakeGh({ perDay: 60, days: 40 }); // 2400 per kind, over the cap
    const { tables, stats } = await buildExport({ repo: "o/r", gh, since: "2026-01-01", now: NOW });
    assert.equal(tables.issues.length, 2400);
    assert.equal(tables.prs.length, 2400);
    assert.equal(calls.rest, 0);
    assert.deepEqual(stats.capped, []);
    assert.ok(calls.search > 48);
  });
  it("R2: every table row carries the schema version; --anonymize leaves no title, body or login", async () => {
    const { gh } = fakeGh({ perDay: 1, days: 3, comments: { 1: telemetry(1, "1.2.3") } });
    const { tables } = await buildExport({ repo: "o/r", gh, since: "2026-01-01", now: NOW, anonymize: true });
    for (const t of EXPORT_TABLES) { assert.ok(tables[t].length > 0, t); for (const r of tables[t]) assert.equal(r.schema_version, EXPORT_SCHEMA_VERSION); }
    const text = JSON.stringify(tables);
    for (const bad of ["SECRET TITLE", "SECRET BODY", "bob", "alice", "\"login\"", "\"author\"", "\"title\"", "\"body\""]) assert.ok(!text.includes(bad), bad);
    assert.match(tables.issues[0].title_hash, /^sha256:[0-9a-f]{64}$/);
    const plain = (await buildExport({ repo: "o/r", gh, since: "2026-01-01", now: NOW })).tables;
    assert.equal(plain.issues[0].title, "SECRET TITLE");
    assert.equal(plain.issues[0].author, "bob");
  });
  it("R3: runs carry the version; a run without one is flagged, not dropped", async () => {
    const { gh } = fakeGh({ perDay: 3, days: 1, comments: { 1: telemetry(1, "1.2.3"), 2: telemetry(2, null) } });
    const { tables } = await buildExport({ repo: "o/r", gh, since: "2026-01-01", now: NOW });
    const byIssue = Object.fromEntries(tables.runs.map((r) => [r.issue, r]));
    assert.equal(byIssue[1].version, "1.2.3");
    assert.equal(byIssue[1].version_missing, false);
    assert.equal(byIssue[2].version, null);
    assert.equal(byIssue[2].version_missing, true);
    assert.ok(byIssue[2].flags.includes("version_missing"));
    assert.equal(byIssue[1].outcome, "merged");
    assert.equal(byIssue[1].cost_usd, 1);
    assert.equal(tables.issues.find((i) => i.number === 1).run, "r1");
  });
  it("R9: local logs only fill runs GitHub lacks; a clean machine yields the same GitHub runs", async () => {
    const { gh } = fakeGh({ perDay: 1, days: 3, comments: { 1: telemetry(1, "1.2.3") } });
    const local = [{ source: "local", repo: "o/r", issue: 1, run: "local1", version: "9", finished: true, phases: {} }, { source: "local", repo: "o/r", issue: 77, run: "l77", version: null, finished: false, phases: {} }];
    const clean = (await buildExport({ repo: "o/r", gh, since: "2026-01-01", now: NOW })).tables.runs;
    const filled = (await buildExport({ repo: "o/r", gh, since: "2026-01-01", now: NOW, localRuns: local })).tables.runs;
    assert.deepEqual(filled.filter((r) => r.source === "github"), clean);
    const l = filled.find((r) => r.issue === 77);
    assert.ok(l.flags.includes("local_only") && l.flags.includes("version_missing"));
    assert.equal(filled.filter((r) => r.issue === 1).length, 1);
  });
});

describe("stats export CLI", () => {
  it("writes four JSONL files, byte-identical across runs; rejects a missing --out", async () => {
    const dir = tmpDir("exp-");
    const { gh } = fakeGh({ perDay: 1, days: 2 });
    const run = async (argv) => { const w = process.stdout.write, e = process.stderr.write; process.stdout.write = () => true; process.stderr.write = () => true; try { return await runStats(argv, { gh, now: () => NOW, runsDir: join(dir, "none") }); } finally { process.stdout.write = w; process.stderr.write = e; } };
    assert.equal(await run(["export", "--repo", "o/r", "--out", join(dir, "a"), "--since", "2026-01-01"]), 0);
    assert.equal(await run(["export", "--repo", "o/r", "--out", join(dir, "b"), "--since", "2026-01-01"]), 0);
    for (const t of EXPORT_TABLES) assert.equal(readFileSync(join(dir, "a", `${t}.jsonl`), "utf8"), readFileSync(join(dir, "b", `${t}.jsonl`), "utf8"));
    assert.equal(await run(["export", "--repo", "o/r"]), 2);
    assert.equal(await run(["export", "--repo", "o/r", "--out", join(dir, "c"), "--bogus"]), 2);
    assert.equal(await run(["export", "--repo", "o/r", "--out", join(dir, "c"), "--since", "1.2.3"]), 1);
  });
});

describe("docs and run columns", () => {
  it("R4: docs/STATS-EXPORT.md documents every table and the schema version", () => {
    const doc = readFileSync(fileURLToPath(new URL("../../docs/STATS-EXPORT.md", import.meta.url)), "utf8");
    for (const t of EXPORT_TABLES) assert.ok(doc.includes(`\`${t}\``), t);
    assert.match(doc, /schema_version/);
    assert.match(doc, /--anonymize/);
  });
  it("R8: runs rows carry version, outcome, tokens, cost, phases and needs-human", async () => {
    const { gh } = fakeGh({ perDay: 1, days: 1, comments: { 1: telemetry(1, "1.2.3") } });
    const { tables } = await buildExport({ repo: "o/r", gh, since: "2026-01-01", now: NOW });
    const r = tables.runs[0];
    for (const k of ["version", "outcome", "tokens", "cost_usd", "phases", "needs_human"]) assert.ok(k in r, k);
    assert.equal(r.needs_human, false);
    assert.equal(r.tokens.output, 10);
  });
});
