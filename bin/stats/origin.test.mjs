// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { originKind, outcomeOf, originReport, originShare, gatherOriginIssues, renderOrigin } from "./origin.mjs";
import { buildReport, parseArgs } from "./index.mjs";

const human = { login: "a", is_bot: false }, bot = { login: "forge", is_bot: true };
const iss = (n, extra = {}) => ({ number: n, title: `issue ${n}`, body: "", labels: [], createdAt: "2026-11-01T00:00:00Z", state: "CLOSED", stateReason: "COMPLETED", author: bot, ...extra });
const run = (n, usd, reason = "merged") => ({ issue: n, reason, phases: { implement: { usd } } });

describe("stats --origin (#5294)", () => {
  it("classifies by markers first, human author as requested, else unknown", () => {
    assert.equal(originKind(iss(1, { body: "<!-- FORGE:PRODWATCH source=x -->", author: human })), "production");
    assert.equal(originKind(iss(2, { labels: ["review-finding"], author: human })), "review-finding");
    assert.equal(originKind(iss(3, { labels: [{ name: "staging-review" }] })), "review-finding");
    assert.equal(originKind(iss(4, { body: "<!-- FORGE:DEFERRED_FROM: #1 -->" })), "follow-up");
    assert.equal(originKind(iss(5, { author: human })), "requested");
    assert.equal(originKind(iss(6)), "unknown");
    assert.equal(originKind(iss(7, { author: undefined })), "unknown");
  });
  it("classifies outcomes", () => {
    assert.equal(outcomeOf(iss(1, { state: "OPEN", stateReason: null })), "open");
    assert.equal(outcomeOf(iss(1, { stateReason: "NOT_PLANNED" })), "closed-invalid");
    assert.equal(outcomeOf(iss(1, { stateReason: "COMPLETED", labels: ["duplicate"] })), "closed-invalid");
    assert.equal(outcomeOf(iss(1, { stateReason: "COMPLETED" })), "merged");
    assert.equal(outcomeOf(iss(1, { stateReason: null }), run(1, 1)), "merged");
    assert.equal(outcomeOf(iss(1, { stateReason: null })), "other-closed");
  });
  const ISSUES = [iss(1, { author: human }), iss(2, { labels: ["review-finding"] }), iss(3, { labels: ["review-finding"], stateReason: "NOT_PLANNED" }),
    iss(4, { body: "<!-- FORGE:DEFERRED_FROM: #1 -->", state: "OPEN", stateReason: null }), iss(5), iss(6, { createdAt: "2026-09-01T00:00:00Z" }), iss(7, { isPr: true })];
  it("counts, cost share, unknown cost and window", () => {
    const r = originReport({ issues: ISSUES, runs: [run(1, 6), run(2, 2), run(3, 2, "failed")], since: "2026-10-01", repo: "o/r" });
    assert.equal(r.total, 5);
    assert.deepEqual(Object.fromEntries(Object.entries(r.by_origin).map(([k, v]) => [k, v.count])), { requested: 1, session: 0, production: 0, "review-finding": 2, "follow-up": 1, unknown: 1 });
    assert.equal(r.by_origin["review-finding"].cost_usd, 4);
    assert.equal(r.by_origin["review-finding"].outcomes["closed-invalid"], 1);
    assert.equal(r.by_origin["follow-up"].cost_unknown, 1);
    assert.equal(r.by_origin["follow-up"].outcomes.open, 1);
    assert.equal(r.cost_usd, 10);
    assert.equal(r.pipeline.cost_share, 0.4);
    assert.match(renderOrigin(r), /pipeline-originated: 3 issues, \$4\.00 of \$10\.00 \(40\.0%/);
  });
  it("no recorded cost gives a null share, not 0", () => {
    assert.equal(originReport({ issues: [iss(1)], runs: [] }).pipeline.cost_share, null);
  });
  it("gatherOriginIssues throws on unreadable output", async () => {
    await assert.rejects(gatherOriginIssues({ gh: async () => "nope", repo: "o/r", since: "2026-10-01" }), /unreadable/);
  });
  it("parseArgs and buildReport wire --origin with stubbed gh", async () => {
    const o = parseArgs(["--origin", "--repo", "o/r", "--since", "2026-10-01"]);
    assert.equal(o.origin, true);
    const gh = async (args) => (args[0] === "issue" ? JSON.stringify(ISSUES) : "[]");
    const rep = await buildReport({ ...o, cache: false, local: false }, { gh, env: {}, now: () => Date.parse("2026-11-10T00:00:00Z") });
    assert.equal(rep.query.origin.total, 5);
    assert.equal(rep.query.origin.since, "2026-10-01");
  });
});

describe("FORGE:ORIGIN stamp (#6414)", () => {
  const stamp = (by, phase = null) => `<!-- FORGE:ORIGIN {"v":1,"by":"${by}","phase":${phase ? `"${phase}"` : "null"},"parent":null,"run":null} -->`;
  it("the stamp wins over labels and survives label edits", () => {
    const s = iss(1, { body: stamp("human"), labels: ["review-finding"] });
    assert.equal(originKind(s), "requested");
    assert.equal(originKind({ ...s, labels: [] }), "requested");
    assert.equal(originKind(iss(2, { body: stamp("session"), author: human })), "session");
    assert.equal(originKind(iss(3, { body: stamp("pipeline", "decompose") })), "follow-up");
    assert.equal(originKind(iss(4, { body: stamp("pipeline", "prodwatch") })), "production");
  });
  it("stamped postdeploy-check and postdeploy-monitor issues are production (#6492)", () => {
    assert.equal(originKind(iss(8, { body: stamp("pipeline", "postdeploy-check") })), "production");
    assert.equal(originKind(iss(9, { body: stamp("pipeline", "postdeploy-monitor") })), "production");
    const s = originShare({ issues: [iss(8, { body: stamp("pipeline", "postdeploy-check") }), iss(9, { body: stamp("pipeline", "postdeploy-monitor") })], now: Date.parse("2026-11-02T00:00:00Z") });
    assert.equal(s.production, 2);
    assert.equal(s.pipeline, 0);
  });
  it("a malformed or unknown stamp falls back to labels (negative examples)", () => {
    assert.equal(originKind(iss(5, { body: '<!-- FORGE:ORIGIN {"by":"alien"} -->', labels: ["review-finding"] })), "review-finding");
    assert.equal(originKind(iss(6, { body: "<!-- FORGE:ORIGIN not-json -->", author: human })), "requested");
    assert.equal(originKind(iss(7, { body: "mentions FORGE:ORIGIN in prose" })), "unknown");
  });
  it("reports how many issues fell back to labels", () => {
    const r = originReport({ issues: [iss(1, { body: stamp("human") }), iss(2, { body: stamp("session") }), iss(3, { labels: ["review-finding"] }), iss(4)], runs: [] });
    assert.equal(r.label_fallback, 2);
    assert.equal(r.by_origin.session.count, 1);
    assert.match(renderOrigin(r), /label fallback: 2/);
  });
});

describe("originShare (#6409)", () => {
  const NOW = Date.parse("2026-11-10T00:00:00Z"), at = (d) => new Date(NOW - d * 3600000).toISOString();
  const mix = (total, pipeline, extra = []) => [
    ...Array.from({ length: pipeline }, (_, i) => iss(100 + i, { labels: ["review-finding"], createdAt: at(i + 1) })),
    ...Array.from({ length: total - pipeline }, (_, i) => iss(500 + i, { author: human, createdAt: at(i + 1) })), ...extra];
  it("50% review-finding of 40 fires; 30% does not; under 30 issues never fires", () => {
    const hi = originShare({ issues: mix(40, 20), now: NOW });
    assert.equal(hi.fired, true);
    assert.equal(hi.share, 0.5);
    assert.deepEqual(hi.top, { origin: "review-finding", count: 20 });
    assert.equal(originShare({ issues: mix(40, 12), now: NOW }).fired, false);
    assert.equal(originShare({ issues: mix(29, 20), now: NOW }).fired, false);
    assert.equal(originShare({ issues: mix(30, 20), now: NOW }).fired, true);
    assert.equal(originShare({ issues: [], now: NOW }).share, null);
  });
  it("post-deploy, monitoring and prod-watch issues are counted apart, out of the share", () => {
    const prod = ["post-deploy", "monitoring", "prod-watch"].map((l, i) => iss(900 + i, { labels: [l], createdAt: at(2) }));
    const r = originShare({ issues: mix(40, 12, prod), now: NOW });
    assert.equal(r.production, 3);
    assert.equal(r.n, 40);
    assert.equal(r.share, 0.3);
    assert.equal(r.fired, false);
    assert.equal(originShare({ issues: [...mix(29, 20), ...Array.from({ length: 20 }, (_, i) => iss(950 + i, { labels: ["monitoring"], createdAt: at(1) }))], now: NOW }).fired, false);
  });
  it("only the trailing 7 days and no PRs; follow-up can be the top class; threshold is a parameter", () => {
    const old = iss(1, { labels: ["review-finding"], createdAt: at(24 * 8) }), pr = iss(2, { labels: ["review-finding"], isPr: true, createdAt: at(1) });
    const fu = Array.from({ length: 3 }, (_, i) => iss(20 + i, { body: "<!-- FORGE:DEFERRED_FROM: #1 -->", createdAt: at(1) }));
    const r = originShare({ issues: [old, pr, ...fu, ...mix(30, 1)], now: NOW, threshold: 0.1 });
    assert.equal(r.n, 33);
    assert.deepEqual(r.top, { origin: "follow-up", count: 3 });
    assert.equal(r.fired, true, "4/33 = 12% is above the 0.1 threshold");
    assert.equal(originShare({ issues: [old, pr, ...fu, ...mix(30, 1)], now: NOW }).fired, false);
  });
  it("a stamped session issue is counted, never NaN, and is not pipeline (#6414)", () => {
    const sess = iss(1, { body: '<!-- FORGE:ORIGIN {"v":1,"by":"session","phase":null,"parent":null,"run":null} -->', createdAt: at(1) });
    const r = originShare({ issues: [sess, ...mix(30, 0)], now: NOW });
    assert.equal(r.counts.session, 1);
    assert.equal(r.pipeline, 0);
  });
  it("negative: unlabelled bot issues and similar labels are not production", () => {
    assert.equal(originKind(iss(1, { labels: ["post-deploy-check"] })), "unknown");
    assert.equal(originKind(iss(2, { labels: ["monitoring"], author: human })), "production");
  });
});
