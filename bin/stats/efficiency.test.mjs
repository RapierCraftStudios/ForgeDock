// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpDir } from "../tests/_tmp.mjs";
import { TRIGGERS } from "../lean/fixround.mjs";
import {
  TRIGGER_CAUSE, RETRY_CAUSES, WEEK_MS, codeCause, issueSlices, sliceRetries, issueQuality, acceptanceOf, efficiencyMetrics,
  COMPARE_KEYS, upgradeCodesOf, batchEfficiency, windowEfficiency, formatEfficiencyLines, parseWindows, compareEfficiency, formatCompareLines,
} from "./efficiency.mjs";
import { comparePivot, parseArgs, runStats } from "./index.mjs";
import { runLogPath } from "../engine/runlog.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const FX = join(here, "fixtures", "efficiency-20261022");
const AL = "RapierCraftStudios/AlterLab";
const B1 = "b20261022-181111-1103229", B2 = "b20261022-183421-1103229";
const NOW = Date.parse("2026-10-23T00:00:00Z");
const DAY = 86400000;

const start = (ts, repo = "o/r") => ({ event: "RUN_START", ts, repo });
const att = (phase, o = {}) => ({ event: "PHASE_ATTEMPT_USAGE", phase, turns: 10, cost_usd: 1, usage: { cache_read_input_tokens: 1000 }, model: "m1", ...o });
const term = (reason, code, o = {}) => ({ event: "RUN_TERMINAL", reason, code, ...o });
const probe = (result, at, trusted = true) => ({ body: `<!-- FORGE:PROBE -->\n## Acceptance probe\n\`{"fix":"abc","result":"${result}"}\``, created_at: new Date(at).toISOString(),
  author_association: trusted ? "OWNER" : "NONE", user: { type: trusted ? "Bot" : "User", login: "x" } });

describe("#4402 retry causes", () => {
  it("classifies every builder trigger (property: TRIGGERS ⊆ TRIGGER_CAUSE)", () => {
    for (const t of TRIGGERS) assert.ok(Object.hasOwn(TRIGGER_CAUSE, t), `trigger ${t} has no cause`);
    for (const c of Object.values(TRIGGER_CAUSE)) assert.ok(c === null || RETRY_CAUSES.includes(c));
    assert.equal(TRIGGER_CAUSE.post_merge, "code"); assert.equal(TRIGGER_CAUSE.duplicate, "code"); // #4406: builder rework on the merged tree
  });
  it("maps lane-rerun codes by family", () => {
    assert.equal(codeCause("env.tool_missing"), "env");
    assert.equal(codeCause("followup.unavailable"), "engine");
    assert.equal(codeCause("engine.error"), "engine");
    assert.equal(codeCause("conformance.unimplemented"), "code");
    assert.equal(codeCause("review.failed"), "review");
    assert.equal(codeCause("weird"), "unknown");
    assert.equal(codeCause(null), "unknown");
  });
  it("counts triggered attempts by cause and legacy attempts beyond plan + build as unknown", () => {
    const s = issueSlices([start("t"), att("implement", { trigger: "plan" }), att("implement", { trigger: "build" }), att("implement", { trigger: "ci_red" }),
      att("implement", { trigger: "context_restart" }), att("implement", { trigger: "ci_unavailable" }), att("review", { trigger: "review" }), att("implement", { trigger: "review" })])[0];
    assert.deepEqual(sliceRetries(s), { env: 1, engine: 1, code: 1, review: 1, unknown: 0 });
    const legacy = issueSlices([start("t"), att("implement"), att("implement"), att("implement"), att("implement"), att("review")])[0];
    assert.deepEqual(sliceRetries(legacy), { env: 0, engine: 0, code: 0, review: 0, unknown: 2 });
  });
});

describe("#4402 issue quality and acceptance", () => {
  it("tags root cause + file:line + fix design", () => {
    assert.equal(issueQuality("## Root Cause\nx at `bin/a.mjs:12`\n## Fix design\ny").tag, "full");
    assert.equal(issueQuality("**Root cause**: z\n### Proposal\nfoo").tag, "partial");
    assert.equal(issueQuality("just words, see a.js:3").tag, "partial");
    assert.equal(issueQuality("plain text").tag, "none");
    assert.equal(issueQuality("<!-- ## Root Cause a.js:1 ## Fix -->\nnothing").tag, "none");
    assert.equal(issueQuality("<!-- ## Root Cause a.js:1\n## Fix design\nunclosed").tag, "none");
    assert.equal(issueQuality(null).tag, "none");
  });
  it("is pending under 7 days, then pass only when every record within 7 days passes", () => {
    const t0 = NOW - WEEK_MS;
    assert.equal(acceptanceOf([], NOW), "unprobed");
    assert.equal(acceptanceOf([probe("pass", t0 + 1)], NOW), "pending");
    assert.equal(acceptanceOf([probe("pass", t0)], NOW), "pass", "exactly 7 days settles");
    assert.equal(acceptanceOf([probe("pass", t0), probe("fail", t0 + WEEK_MS)], NOW + WEEK_MS), "fail");
    assert.equal(acceptanceOf([probe("pass", t0), probe("fail", t0 + WEEK_MS + 1)], NOW + WEEK_MS), "pass", "a fail after the window does not count");
    assert.equal(acceptanceOf([probe("fail", t0, false)], NOW), "unprobed", "untrusted records are ignored");
  });
});

describe("#4402 efficiencyMetrics", () => {
  const logs = new Map([
    [1, [start("2026-10-01T00:00:00Z"), att("implement", { trigger: "plan" }), att("implement", { trigger: "build" }), term("needs-human", "env.tool_missing"),
      start("2026-10-02T00:00:00Z"), att("implement", { trigger: "build", model: "m2", turns: 30, usage: { cache_read_input_tokens: 9000 } }), att("review", { cost_usd: 0.5 }),
      term("merged", "completed", { turns: { size: "S" } }), start("2026-10-09T00:00:00Z"), att("implement", { cost_usd: 99 })]],
    [2, [start("2026-10-02T00:00:00Z", "x/y"), att("implement", { cost_usd: 50 }), term("merged", "completed"),
      start("2026-10-03T00:00:00Z"), att("implement", { trigger: "build" }), term("merged", "completed")]],
  ]);
  const entries = [
    { row: { issue: 1, outcome: "merged" }, settleAt: "2026-10-05T00:00:00Z" },
    { row: { issue: 2, outcome: "merged" }, settleAt: null },
    { row: { issue: 3, outcome: "needs-human", code: "builder.blocked", detail: "Builder is blocked (promotion): on staging", cost_usd: 0.3 } },
    { row: { issue: 4, outcome: "needs-human", code: "builder.blocked", detail: "Builder is blocked (credentials): x", cost_usd: 0.3 } },
    { row: { issue: 5, outcome: "held", prefilter: { parked: true, kind: "awaiting-promotion" }, cost_usd: 0 } },
  ];
  const issues = new Map([[1, { body: "## Root cause\na.js:1\n## Fix", labels: [], comments: [probe("pass", NOW - 8 * DAY)] }],
    [2, { body: "x", labels: ["size:L"], comments: [] }]]);
  const m = efficiencyMetrics({ entries, logs, issues, repo: "o/r", now: NOW });

  it("sums the cost to merge over earlier slices, bounded by the settle time and the repo", () => {
    assert.equal(m.merged, 2);
    assert.deepEqual(m.per_issue.map((p) => [p.issue, p.slices, p.cost_usd, p.implement_turns, p.size]), [[1, 2, 3.5, 50, "S"], [2, 1, 1, 10, "L"]]);
    assert.equal(m.usd_per_merge, 2.25);
    assert.equal(m.turns_per_merge, 30);
    assert.equal(m.context_per_turn, 200);
    assert.deepEqual(Object.keys(m.by_size), ["S", "L"]);
    assert.deepEqual(m.by_model.m2, { merges: 1, attempts: 1, turns: 30, cost_usd: 1, usd_per_merge: 1, turns_per_merge: 30, context_per_turn: 300 });
  });
  it("counts retries by cause including lane reruns", () => {
    assert.deepEqual(m.retries, { total: 1, per_merge: 0.5, by_cause: { env: 1, engine: 0, code: 0, review: 0, unknown: 0 }, lane_reruns: 1 });
  });
  it("#6425 efficiency counts BLOCK_ESCALATION actions and prints them only when present", () => {
    const evs = [start("2026-10-02T00:00:00Z"), { event: "BLOCK_ESCALATION", kind: "env", from_tier: "mid", action: "end-env", reason: "r" },
      { event: "BLOCK_ESCALATION", kind: "capability", from_tier: "mid", action: "escalate", reason: "r" }, att("implement", { trigger: "block_escalation" }), term("merged", "completed")];
    const mm = efficiencyMetrics({ entries: [{ row: { issue: 9, outcome: "merged" }, settleAt: null }], logs: new Map([[9, evs]]), issues: null, repo: "o/r", now: NOW });
    assert.deepEqual(mm.block_escalations, { "end-env": 1, escalate: 1 });
    assert.equal(mm.retries.by_cause.code, 1, "block_escalation is a code retry");
    assert.ok(formatEfficiencyLines(mm).includes("block escalations: end-env 1, escalate 1"));
    assert.deepEqual(m.block_escalations, {});
    assert.ok(!formatEfficiencyLines(m).some((l) => l.startsWith("block escalations")));
  });
  it("lists no-action lanes: parked and promotion-blocked only", () => {
    assert.equal(m.no_action.lanes, 2);
    assert.deepEqual(Object.keys(m.no_action.by_kind).sort(), ["awaiting-promotion", "blocked-promotion"]);
    assert.equal(m.no_action.cost_usd, 0.3);
  });
  it("compares quality tags and reports the acceptance rate", () => {
    assert.equal(m.quality.full.n, 1);
    assert.equal(m.quality.none.n, 1);
    assert.equal(m.quality.partial.n, 0);
    assert.deepEqual(m.acceptance, { pass: 1, fail: 0, pending: 0, unprobed: 1, unprobed_issues: [2], probed: 1, pass_rate: 1 });
  });
  it("lists merged issues with no acceptance probe declared (#4908)", () => {
    assert.ok(formatEfficiencyLines(m).includes("unprobed merged issues (no acceptance probe declared): #2"));
  });
  it("renders n/a, never NaN, for an empty cohort", () => {
    const lines = formatEfficiencyLines(efficiencyMetrics({}));
    assert.equal(lines.length, 13);
    assert.equal(lines[9], "implement wall p50 n/a, merge rate n/a, conformance pass n/a"); // #4491, appended
    assert.equal(lines[10], "baseline tokens by profile: n/a"); // #5348
    assert.equal(lines[11], "narrow sessions per merged lane: n/a (0 over 0 merged; baseline 0.31)"); // #6675
    assert.equal(lines[12], "wait (non-model time): n/a"); // #5349
    assert.ok(!lines.some((l) => /NaN|undefined/.test(l)), lines.join("\n"));
    assert.match(lines[0], /^efficiency: merged 0, n\/a\/merge/);
    assert.equal(lines[6], "acceptance (7d after promotion): n/a");
    assert.equal(lines[7], "tools: calls/turn p50 n/a, re-reads (>=3x same path)/merge n/a");
    assert.equal(lines[8], "lanes: light 0 ($0.00), upgraded 0 ($0.00), full 0 ($0.00); upgrade rate n/a");
  });
});

describe("#4452 light/full split and upgrade rate", () => {
  // issue 1: light, merged; 2: light then upgraded in the same run, merged; 3: full, merged; 4: light, failed; 5: upgraded, failed
  const logs = new Map([
    [1, [start("2026-10-22T10:00:00Z"), { event: "LIGHT_ELIGIBILITY", light: true }, att("implement", { trigger: "build", cost_usd: 0.9, cost_usd_delta: 0.4 }), { event: "LIGHT_DONE" }, att("review", { cost_usd: 0.05 }), term("merged", "merged")]],
    [2, [start("2026-10-22T10:00:00Z"), att("implement", { trigger: "build", cost_usd_delta: 0.3 }), { event: "LIGHT_UPGRADE", reasons: [{ code: "diff_lines" }] }, att("implement", { trigger: "plan", cost_usd_delta: 0.5 }), term("merged", "merged")]],
    [3, [start("2026-10-22T10:00:00Z"), att("implement", { trigger: "plan", cost_usd_delta: 0.6 }), att("implement", { trigger: "build", cost_usd: 1.2, cost_usd_delta: 0.4 }), term("merged", "merged")]],
    [4, [start("2026-10-22T10:00:00Z"), att("implement", { trigger: "build", cost_usd_delta: 0.2 }), { event: "LIGHT_DONE" }, term("failed", "ci.red")]],
    [5, [start("2026-10-22T10:00:00Z"), att("implement", { trigger: "build", cost_usd_delta: 0.1 }), { event: "LIGHT_UPGRADE" }, term("failed", "conformance.unimplemented")]],
  ]);
  const entries = [1, 2, 3, 4, 5].map((issue) => ({ row: { issue, outcome: issue <= 3 ? "merged" : "failed" }, settleAt: null }));
  const m = efficiencyMetrics({ entries, logs, repo: "o/r" });

  it("tags each lane slice by shape from LIGHT_DONE / LIGHT_UPGRADE", () => {
    assert.deepEqual(issueSlices(logs.get(1)).map((s) => s.shape), ["light"]);
    assert.deepEqual(issueSlices(logs.get(2)).map((s) => s.shape), ["upgraded"]);
    assert.deepEqual(issueSlices(logs.get(3)).map((s) => s.shape), ["full"]);
  });
  it("splits every lane (all outcomes) by shape with true #4407 delta costs and computes the upgrade rate", () => {
    assert.deepEqual(m.lanes, {
      light: { n: 2, cost_usd: 0.65 }, // 0.4 delta (not the 0.9 running total) + 0.05 review + 0.2
      upgraded: { n: 2, cost_usd: 0.9 },
      full: { n: 1, cost_usd: 1 }, // 0.6 + 0.4 delta, not 1.2
      upgrade_rate: 0.5,
      upgrade_reasons: { diff_lines: 1 }, // #6663: issue 5 has a LIGHT_UPGRADE without reasons
    });
  });
  it("counts LIGHT_UPGRADE reason codes (#6663): `codes`, else `reasons`; a malformed entry is ignored", () => {
    assert.deepEqual(upgradeCodesOf({ codes: ["repro_not_red", "scope_creep"], reasons: [{ code: "x" }] }), ["repro_not_red", "scope_creep"]);
    assert.deepEqual(upgradeCodesOf({ reasons: [{ code: "diff_lines" }, null, { code: "" }, {}] }), ["diff_lines"]);
    assert.deepEqual(upgradeCodesOf({}), []);
    assert.deepEqual(issueSlices([start("2026-10-22T10:00:00Z"), { event: "LIGHT_UPGRADE", codes: ["repro_not_red"] }, term("failed", "x")])[0].upgradeCodes, ["repro_not_red"]);
    assert.deepEqual(m.per_issue.map((x) => [x.issue, x.shape]), [[1, "light"], [2, "upgraded"], [3, "full"]]);
  });
  it("the batch report prints the split and the upgrade rate", () => {
    const lines = formatEfficiencyLines(m);
    assert.equal(lines.find((l) => l.startsWith("lanes:")), "lanes: light 2 ($0.65), upgraded 2 ($0.90), full 1 ($1.00); upgrade rate 50% (2/4)");
  });
});

describe("#4410 tool calls per turn and re-reads", () => {
  const tools = (calls, turns, rereads) => ({ tools: { calls, turns, per_turn: calls / turns, rereads, top: [] } });
  const logs = new Map([
    [1, [start("2026-10-01T00:00:00Z"), att("implement", { trigger: "plan", ...tools(4, 4, 0) }), att("implement", { trigger: "build", ...tools(8, 4, 2) }),
      att("review", tools(50, 1, 9)), term("merged", "completed")]],
    [2, [start("2026-10-01T00:00:00Z"), att("implement", { trigger: "build", ...tools(30, 10, 1) }), term("merged", "completed")]],
    [3, [start("2026-10-01T00:00:00Z"), att("implement", { trigger: "build", ...tools(5, 5, 0) }), term("merged", "completed")]],
    [4, [start("2026-10-01T00:00:00Z"), att("implement", { trigger: "build" }), term("merged", "completed")]],
  ]);
  const entries = [1, 2, 3, 4].map((issue) => ({ row: { issue, outcome: "merged" }, settleAt: null }));
  const m = efficiencyMetrics({ entries, logs, repo: "o/r", now: NOW });

  it("p50 over lanes with tool data of implement calls / implement tool turns; re-reads per such lane", () => {
    // lane 1: 12/8 = 1.5 (review excluded), lane 2: 3, lane 3: 1; lane 4 has no tool data
    assert.equal(m.tool_calls_per_turn_p50, 1.5);
    assert.equal(m.rereads_per_merge, 1);
    const p = Object.fromEntries(m.per_issue.map((x) => [x.issue, x]));
    assert.equal(p[1].implement_tool_calls_per_turn, 1.5); assert.equal(p[1].implement_rereads, 2);
    assert.equal("implement_tool_calls_per_turn" in p[4], false);
    assert.equal(formatEfficiencyLines(m).find((l) => l.startsWith("tools:")), "tools: calls/turn p50 1.50, re-reads (>=3x same path)/merge 1.00");
  });
  it("null without tool data (older logs)", () => {
    const e = efficiencyMetrics({ entries: [entries[3]], logs, repo: "o/r", now: NOW });
    assert.equal(e.tool_calls_per_turn_p50, null); assert.equal(e.rereads_per_merge, null);
  });
});

describe("#4402 reproduces the 2026-10-22 AlterLab batches (#4389-#4394)", () => {
  const window = async (gh = null) => (await windowEfficiency({ batchRoot: join(FX, "batches"), runsDir: join(FX, "runs"), repo: AL, gh, now: NOW, windows: [7 * DAY] }))["7d"];
  it("implement $85.98 against review $3.13 over the 10 merged lanes, per-issue turns, cache-read and cost", async () => {
    const m = await window();
    assert.equal(m.batches, 2);
    assert.equal(m.merged, 10);
    assert.equal(m.implement_usd.toFixed(2), "85.98");
    assert.equal(m.review_usd.toFixed(2), "3.13");
    assert.equal(Math.round((m.implement_usd / (m.implement_usd + m.review_usd)) * 100), 96);
    assert.equal(m.implement_turns, 802);
    assert.equal(m.implement_cache_read, 92215514);
    assert.equal(m.context_per_turn, 114982);
    assert.equal(m.turns_per_merge, 80.2);
    const p = Object.fromEntries(m.per_issue.map((x) => [x.issue, x]));
    const mm = (x) => `${(x / 1e6).toFixed(1)}M`;
    assert.deepEqual([p[36629].implement_turns, mm(p[36629].implement_cache_read), p[36629].implement_usd.toFixed(2)], [124, "22.6M", "19.80"]);
    assert.deepEqual([p[36143].implement_turns, mm(p[36143].implement_cache_read), p[36143].implement_usd.toFixed(2), p[36143].slices], [165, "14.2M", "15.03", 2]);
    assert.equal(p[36143].retries.code, 1);
    assert.deepEqual([p[36627].implement_turns, mm(p[36627].implement_cache_read), p[36627].implement_usd.toFixed(2)], [102, "15.8M", "9.20"]);
    assert.deepEqual([p[36620].implement_turns, mm(p[36620].implement_cache_read)], [91, "12.2M"]);
    assert.deepEqual([p[36612].implement_turns, p[36612].implement_usd.toFixed(2)], [19, "1.23"]);
    assert.deepEqual([p[36619].slices, p[36619].retries.env, p[36619].retries.engine], [4, 1, 2]);
  });
  it("batch 183421: 32 promotion-blocked no-action lanes for $10.13 and the #4389 outcome table", async () => {
    const b = await batchEfficiency({ batchDir: join(FX, "batches", B2), runsDir: join(FX, "runs"), now: NOW });
    assert.equal(b.batch, B2);
    assert.deepEqual([b.no_action.lanes, b.no_action.cost_usd.toFixed(2), Object.keys(b.no_action.by_kind)], [32, "10.13", ["blocked-promotion"]]);
    const { readFileSync } = await import("node:fs");
    const rows = JSON.parse(readFileSync(join(FX, "batches", B2, "report.json"), "utf8")).rows;
    const by = (o) => { const xs = rows.filter((r) => r.outcome === o); return [xs.length, xs.reduce((a, r) => a + r.cost_usd, 0).toFixed(2)]; };
    assert.deepEqual([by("merged"), by("dependency-blocked"), by("invalid")], [[7, "52.97"], [3, "1.27"], [2, "0.82"]]);
    const b1 = await batchEfficiency({ batchDir: join(FX, "batches", B1), runsDir: join(FX, "runs"), now: NOW });
    assert.equal(b1.merged + b.merged, 10);
  });
  it("a gh failure leaves quality and acceptance n/a with a note, never throws", async () => {
    const m = await window(async () => { throw new Error("HTTP 502"); });
    assert.equal(m.quality, null);
    assert.equal(m.acceptance, null);
    assert.match(formatEfficiencyLines(m).join("\n"), /issue quality: n\/a \(gh failed \(HTTP 502\)\)/);
  });
  it("windows exclude batches outside the window and other repos", async () => {
    const out = await windowEfficiency({ batchRoot: join(FX, "batches"), runsDir: join(FX, "runs"), repo: AL, now: NOW + 30 * DAY, windows: [7 * DAY, 60 * DAY] });
    assert.deepEqual([out["7d"].batches, out["7d"].merged, out["60d"].batches, out["60d"].merged], [0, 0, 2, 10]);
    const other = await windowEfficiency({ batchRoot: join(FX, "batches"), runsDir: join(FX, "runs"), repo: "o/r", now: NOW, windows: [7 * DAY] });
    assert.equal(other["7d"].batches, 0);
  });
  it("an issue in two batches counts once, with its latest row", async () => {
    const root = tmpDir("eff-root-");
    for (const [id, created, outcome] of [["b1", "2026-10-20T00:00:00Z", "deferred"], ["b2", "2026-10-21T00:00:00Z", "merged"]]) {
      mkdirSync(join(root, id), { recursive: true });
      writeFileSync(join(root, id, "plan.json"), JSON.stringify({ v: 1, id, repo: "o/r", created }));
      writeFileSync(join(root, id, "report.json"), JSON.stringify({ rows: [{ issue: 7, outcome, cost_usd: 1 }] }));
    }
    const m = (await windowEfficiency({ batchRoot: root, runsDir: tmpDir("eff-runs-"), repo: "o/r", now: NOW, windows: [7 * DAY] }))["7d"];
    assert.deepEqual([m.batches, m.merged], [2, 1]);
  });
});

describe("#4402 forgedock stats --efficiency", () => {
  it("parses the flags and rejects --batch/--window without --efficiency", () => {
    const o = parseArgs(["--efficiency", "--batch", B2, "--window", "7d,30d"]);
    assert.deepEqual([o.efficiency, o.batch, o.windows], [true, B2, [7 * DAY, 30 * DAY]]);
    assert.throws(() => parseArgs(["--batch", B2]), /need --efficiency/);
    assert.throws(() => parseArgs(["--efficiency", "--batch", "../x"]), /invalid --batch/);
    assert.throws(() => parseWindows("7w"), /--window/);
  });
  it("prints the batch and each window", async () => {
    const out = [], w = process.stdout.write;
    process.stdout.write = (t) => { out.push(String(t)); return true; };
    let code;
    try {
      code = await runStats(["--efficiency", "--batch", B2, "--window", "7d", "--repo", AL],
        { batchRoot: join(FX, "batches"), runsDir: join(FX, "runs"), now: () => NOW, gh: async () => { throw new Error("offline"); } });
    } finally { process.stdout.write = w; }
    assert.equal(code, 0);
    const text = out.join("");
    assert.match(text, new RegExp(`^efficiency \\(batch ${B2}\\): merged 7,`, "m"));
    assert.match(text, /^efficiency \(7d, 2 batches\): merged 10, \$8\.91\/merge \(implement \$85\.98, review \$3\.13\), turns\/merge 80\.2, context\/turn 114982$/m);
    assert.match(text, /^no action: 32 lanes, \$10\.13 \(blocked-promotion 32\)$/m);
  });
});

describe("#4491 before/after compare", () => {
  const PIVOT = Date.parse("2026-10-20T00:00:00Z"), SLUG = "Own/Repo";
  const tools = (calls, turns, rereads) => ({ tools: { calls, turns, per_turn: calls / turns, rereads, top: [] } });
  // pre batch (10-18): issues 1, 2 merged (M, full), 3 failed; post batch (10-21): issues 4 merged (M, full), 5 merged light, 6 merged (L, full);
  // 8 (pre) and 7 (post) merged with no run log, so both sides hold a size-unknown, shapeless lane
  const lane = (turns, wallMin, t, conf, size = "M", extra = []) => [start("2026-10-01T00:00:00Z", SLUG), att("implement", { trigger: "build", turns, duration_ms: wallMin * 60000, ...t }),
    ...extra, ...(conf ? [{ event: "CONFORMANCE", state: conf }] : []), term("merged", "merged", { turns: { size } })];
  const setup = () => {
    const root = tmpDir("eff-cmp-root-"), runs = tmpDir("eff-cmp-runs-");
    const batch = (id, created, rows) => {
      mkdirSync(join(root, id), { recursive: true });
      writeFileSync(join(root, id, "plan.json"), JSON.stringify({ v: 1, id, repo: SLUG, created }));
      writeFileSync(join(root, id, "report.json"), JSON.stringify({ rows }));
    };
    batch("pre", "2026-10-18T00:00:00Z", [{ issue: 1, outcome: "merged" }, { issue: 2, outcome: "merged" }, { issue: 3, outcome: "failed" }, { issue: 8, outcome: "merged" }]);
    batch("old", "2026-10-10T00:00:00Z", [{ issue: 9, outcome: "merged" }]); // outside the 3-day span
    batch("post", "2026-10-21T00:00:00Z", [{ issue: 4, outcome: "merged" }, { issue: 5, outcome: "merged" }, { issue: 6, outcome: "merged" }, { issue: 7, outcome: "merged" }]);
    const logs = {
      1: lane(40, 30, tools(40, 40, 2), "conforms"), 2: lane(60, 50, tools(60, 60, 4), "nonconforming"),
      3: [start("2026-10-01T00:00:00Z", SLUG), att("implement", { trigger: "build" }), { event: "CONFORMANCE", state: "nonconforming" }, term("failed", "ci.red")],
      4: lane(20, 20, tools(30, 20, 0), "conforms"), 5: lane(5, 2, tools(5, 5, 0), "conforms", "S", [{ event: "LIGHT_DONE" }]), 6: lane(30, 25, tools(30, 30, 1), null, "L"),
      9: lane(99, 99, tools(99, 99, 9), "conforms"),
    };
    for (const [n, evs] of Object.entries(logs)) writeFileSync(runLogPath(runs, Number(n), SLUG), evs.map((e) => JSON.stringify(e)).join("\n") + "\n");
    return { root, runs };
  };

  it("compare splits equal-span cohorts at the pivot with implement wall, merge and conformance rates, and deltas", async () => {
    const { root, runs } = setup();
    const c = await compareEfficiency({ batchRoot: root, runsDir: runs, repo: SLUG, pivot: PIVOT, now: PIVOT + 3 * DAY });
    assert.equal(c.span_days, 3);
    assert.deepEqual([c.pre.batches, c.pre.merged, c.post.batches, c.post.merged], [1, 3, 1, 4]); // 8 and 7 merged without a run log
    assert.equal(c.pre.implement_wall_p50_min, 40); // median of 30 and 50
    assert.equal(c.post.implement_wall_p50_min, 20);
    assert.equal(c.pre.merge_rate, 0.75);
    assert.equal(c.post.merge_rate, 1);
    assert.equal(c.pre.conformance_pass_rate, 0.3333); // 1 of 3 verdicts
    assert.equal(c.post.conformance_pass_rate, 1); // issue 6 has no verdict
    assert.equal(c.delta.turns_per_merge, -19.5); // (40 + 60 + 0) / 3 = 33.3 -> (20 + 5 + 30 + 0) / 4 = 13.8
    assert.equal(c.delta.implement_wall_p50_min, -20);
    assert.equal(c.delta.merge_rate, 0.25);
    assert.equal(c.delta.tool_calls_per_turn_p50, 0);
  });
  it("compare matches full lanes per size present on both sides (light, log-less lanes and unmatched sizes drop out)", async () => {
    const { root, runs } = setup();
    const c = await compareEfficiency({ batchRoot: root, runsDir: runs, repo: SLUG, pivot: PIVOT, now: PIVOT + 3 * DAY });
    assert.deepEqual(Object.keys(c.matched), ["M"]); // issues 7 and 8 (no log, size unknown) are in no bucket
    assert.equal(c.matched.M.pre.context_restarts_per_merge, 0); assert.equal(typeof c.matched.M.pre.usd_per_merge, "number");
    assert.deepEqual((({ usd_per_merge, context_restarts_per_merge, ...x }) => x)(c.matched.M.pre), { n: 2, turns_per_merge: 50, implement_wall_p50_min: 40, tool_calls_per_turn_p50: 1, rereads_per_merge: 3 });
    assert.deepEqual((({ usd_per_merge, context_restarts_per_merge, ...x }) => x)(c.matched.M.post), { n: 1, turns_per_merge: 20, implement_wall_p50_min: 20, tool_calls_per_turn_p50: 1.5, rereads_per_merge: 0 });
    assert.equal(c.matched.M.delta.tool_calls_per_turn_p50, 0.5);
    assert.equal(c.matched.M.delta.turns_per_merge, -30);
  });
  it("compare report lines", async () => {
    const { root, runs } = setup();
    const lines = formatCompareLines(await compareEfficiency({ batchRoot: root, runsDir: runs, repo: SLUG, pivot: PIVOT, now: PIVOT + 3 * DAY }));
    assert.equal(lines[0], "compare: pivot 2026-10-20T00:00:00.000Z, 3.0 days each side (pre 1 batches, post 1 batches)");
    assert.match(lines[1], /^compare pre: n=3 turns\/merge 33\.3, restarts\/merge 0\.00, \$\/merge \$0\.67, implement wall p50 40\.0 min, calls\/turn p50 1\.00, re-reads\/merge 3\.00, merge rate 75%, conformance pass 33%$/);
    assert.match(lines[3], /^compare delta: turns\/merge -?\d+\.\d, restarts\/merge [-+]?0\.00, .*implement wall p50 -20\.0 min, .*merge rate \+25 pts, conformance pass \+67 pts$/);
    assert.match(lines[4], /^compare matched M: pre n=2 post n=1; delta turns\/merge -30\.0, restarts\/merge [-+]?0\.00, \$\/merge [-+]?\d+\.\d\d, implement wall p50 -20\.0 min, calls\/turn p50 \+0\.50, re-reads\/merge -3\.00$/);
    assert.ok(!lines.some((l) => /NaN|undefined/.test(l)), lines.join("\n"));
  });
  it("case-insensitive repo: a lowercase --repo matches the plans and reads the run logs under their spelling", async () => {
    const { root, runs } = setup();
    const c = await compareEfficiency({ batchRoot: root, runsDir: runs, repo: "own/repo", pivot: PIVOT, now: PIVOT + 3 * DAY });
    assert.deepEqual([c.pre.merged, c.post.merged, c.pre.implement_wall_p50_min], [3, 4, 40]);
    const w = (await windowEfficiency({ batchRoot: root, runsDir: runs, repo: "OWN/REPO", now: PIVOT + 3 * DAY, windows: [7 * DAY] }))["7d"];
    assert.deepEqual([w.batches, w.merged], [2, 7]);
  });
  it("compare rejects a pivot in the future and prints a bare n/a delta for empty cohorts", async () => {
    await assert.rejects(compareEfficiency({ batchRoot: tmpDir("eff-cmp-x-"), runsDir: tmpDir("eff-cmp-y-"), pivot: NOW + DAY, now: NOW }), /pivot/);
    const empty = formatCompareLines(await compareEfficiency({ batchRoot: tmpDir("eff-cmp-x-"), runsDir: tmpDir("eff-cmp-y-"), pivot: NOW - DAY, now: NOW }));
    assert.equal(empty[3], "compare delta: turns/merge n/a, restarts/merge n/a, $/merge n/a, implement wall p50 n/a, calls/turn p50 n/a, re-reads/merge n/a, merge rate n/a, conformance pass n/a");
  });
  it("compare and offline flags: parsing, pivot resolution and the offline CLI skips gh", async () => {
    const o = parseArgs(["--efficiency", "--compare", "v1.32.0", "--offline"]);
    assert.deepEqual([o.compare, o.offline], ["v1.32.0", true]);
    assert.throws(() => parseArgs(["--compare", "2026-10-20"]), /need --efficiency/);
    assert.throws(() => parseArgs(["--offline"]), /need --efficiency/);
    assert.throws(() => parseArgs(["--efficiency", "--compare", "last-week"]), /--compare must be/);
    assert.equal(comparePivot("2026-10-20T00:00:00Z"), PIVOT);
    assert.equal(comparePivot("v1.32.0", [{ v: "1.32.0", t: PIVOT / 1000 }]), PIVOT);
    assert.throws(() => comparePivot("9.9.9", []), /no release time known/);
    const { root, runs } = setup();
    const out = [], w = process.stdout.write;
    process.stdout.write = (t) => { out.push(String(t)); return true; };
    let code;
    try {
      code = await runStats(["--efficiency", "--window", "7d", "--compare", "2026-10-20T00:00:00Z", "--offline", "--repo", "own/repo"],
        { batchRoot: root, runsDir: runs, now: () => PIVOT + 3 * DAY, releaseTimes: [], gh: async () => { throw new Error("gh must not be called offline"); } });
    } finally { process.stdout.write = w; }
    assert.equal(code, 0);
    const text = out.join("");
    assert.match(text, /^compare: pivot 2026-10-20T00:00:00\.000Z/m);
    assert.match(text, /^issue quality: n\/a \(no gh\/repo\)$/m);
  });
});

describe("#5347 calls/turn alert", () => {
  const lines = (p50, n) => formatEfficiencyLines({ ...efficiencyMetrics({}), tool_calls_per_turn_p50: p50, tool_calls_per_turn_n: n });
  it("fires below the threshold with enough samples; silent above it, with few samples or no data", () => {
    assert.ok(lines(1.03, 5).some((l) => /^ALERT: calls\/turn p50 1\.03/.test(l)));
    assert.ok(!lines(2.1, 5).some((l) => l.startsWith("ALERT")));
    assert.ok(!lines(1.03, 1).some((l) => l.startsWith("ALERT")));
    assert.ok(!lines(null, 0).some((l) => l.startsWith("ALERT")));
  });
});

describe("#5348 baseline tokens per session profile", () => {
  const ev = (o) => ({ event: "PHASE_ATTEMPT_USAGE", phase: "implement", ...o });
  const logs = new Map([[1, [{ event: "RUN_START", ts: "2026-10-01T00:00:00Z" },
    ev({ trigger: "build", baseline_tokens: 30000, lane_profile: "lane" }), ev({ trigger: "enumerating", baseline_tokens: 9000, lane_profile: "narrow" }),
    ev({ trigger: "duplicate", baseline_tokens: 11000, lane_profile: "narrow" }), ev({ trigger: "ci_red" }),
    { event: "RUN_TERMINAL", reason: "merged", code: "completed" }]]]);
  const m = efficiencyMetrics({ entries: [{ row: { issue: 1, outcome: "merged" }, settleAt: null }], logs, repo: "o/r", now: Date.parse("2026-10-02T00:00:00Z") });
  it("reports sessions and median baseline per lane_profile; attempts without a baseline are skipped", () => {
    assert.deepEqual(m.baseline_by_profile, { lane: { sessions: 1, median: 30000 }, narrow: { sessions: 2, median: 10000 } });
    assert.equal(formatEfficiencyLines(m).find((l) => l.startsWith("baseline tokens")), "baseline tokens by profile: lane n=1 median 30000; narrow n=2 median 10000");
  });
});

describe("#6675 narrow sessions per merged lane", () => {
  const ev = (o) => ({ event: "PHASE_ATTEMPT_USAGE", phase: "implement", ...o });
  const logs = new Map([
    [1, [start("2026-10-01T00:00:00Z"), ev({ trigger: "enumerating", lane_profile: "narrow" }), ev({ trigger: "duplicate", lane_profile: "narrow" }), ev({ trigger: "build", lane_profile: "lane" }), term("merged", "completed")]],
    [2, [start("2026-10-01T01:00:00Z"), ev({ trigger: "enumerating", lane_profile: "narrow" }), term("merged", "completed")]],
    [3, [start("2026-10-01T02:00:00Z"), ev({ trigger: "build", lane_profile: "lane" }), term("merged", "completed")]],
    [4, [start("2026-10-01T03:00:00Z"), ev({ trigger: "enumerating", lane_profile: "narrow" }), term("failed", "builder.blocked")]]]);
  const entries = [1, 2, 3, 4].map((issue) => ({ row: { issue, outcome: issue === 4 ? "blocked" : "merged" }, settleAt: null }));
  const m = efficiencyMetrics({ entries, logs, repo: "o/r", now: Date.parse("2026-10-02T00:00:00Z") });
  it("counts narrow sessions of merged lanes only, per merge and by trigger, against the stored baseline", () => {
    assert.deepEqual(m.narrow_sessions_per_merge, { total: 3, per_merge: 1, by_trigger: { enumerating: 2, duplicate: 1 }, baseline: 0.31 });
    assert.equal(formatEfficiencyLines(m).find((l) => l.startsWith("narrow sessions")), "narrow sessions per merged lane: 1.00 (3 over 3 merged; baseline 0.31; enumerating 2, duplicate 1)");
  });
  it("is zero with no narrow attempts", () => {
    const z = efficiencyMetrics({ entries: [entries[2]], logs, repo: "o/r" });
    assert.equal(z.narrow_sessions_per_merge.total, 0);
    assert.equal(z.narrow_sessions_per_merge.per_merge, 0);
  });
});

describe("#5349 wait attribution in the efficiency report", () => {
  const phases = { plan: { ms: 600000, model_ms: 200000, wait: { heavy_queue: 100000, command: 300000 } }, implement: { ms: 300000, model_ms: 300000 } };
  const logs = new Map([[1, [start("2026-10-22T10:00:00Z"), term("merged", null, { phases })]], [2, [start("2026-10-22T11:00:00Z"), term("merged", null)]]]);
  const row = (issue) => ({ row: { issue, outcome: "merged" }, settleAt: null });
  it("sums non-model time by phase and cause over merged lanes that carry a breakdown", () => {
    const m = efficiencyMetrics({ entries: [row(1), row(2)], logs });
    assert.equal(m.wait.n, 1);
    assert.deepEqual(m.wait.phases.plan.wait, { heavy_queue: 100000, command: 300000 });
    const out = formatEfficiencyLines(m).filter((l) => /wait/.test(l));
    assert.match(out[0], /wait \(non-model time, 1 merged lane\): 6\.7m of 15\.0m wall \(44%\); heavy_queue 1\.7m, command 5\.0m/);
    assert.match(out[1], /wait plan: 6\.7m of 10\.0m \(heavy_queue 1\.7m, command 5\.0m; p50\/p90 heavy_queue 1\.7m\/1\.7m/);
  });
  it("reports n/a for runs recorded before the breakdown existed", () => {
    const m = efficiencyMetrics({ entries: [row(2)], logs });
    assert.equal(m.wait.n, 0);
    assert.ok(formatEfficiencyLines(m).includes("wait (non-model time): n/a"));
  });
});

describe("#5829 context restarts per merge", () => {
  it("counts context_restart builder attempts per merged lane and compares them with $/merge", () => {
    const logs = new Map([[1, [start("2026-10-01T00:00:00Z"), att("implement", { trigger: "build", cost_usd: 2 }), att("implement", { trigger: "context_restart", cost_usd: 1 }),
      att("implement", { trigger: "context_restart", cost_usd: 1 }), term("merged", "completed", { turns: { size: "S" } })]]]);
    const m = efficiencyMetrics({ entries: [{ row: { issue: 1, outcome: "merged" }, settleAt: null }], logs, issues: new Map([[1, { body: "x", labels: [], comments: [] }]]), repo: "o/r", now: NOW });
    assert.equal(m.context_restarts_per_merge, 2);
    assert.equal(m.per_issue[0].context_restarts, 2);
    assert.ok(COMPARE_KEYS.includes("context_restarts_per_merge") && COMPARE_KEYS.includes("usd_per_merge"));
  });
  it("a lane with no restart reports 0", () => {
    const logs = new Map([[1, [start("2026-10-01T00:00:00Z"), att("implement", { trigger: "build" }), term("merged", "completed")]]]);
    const m = efficiencyMetrics({ entries: [{ row: { issue: 1, outcome: "merged" }, settleAt: null }], logs, issues: new Map(), repo: "o/r", now: NOW });
    assert.equal(m.context_restarts_per_merge, 0);
  });
});

describe("#5829 restarts and turns per build, before and after, on a sample", () => {
  // sample: three builds on the old fixed 120K ceiling (two kill-and-restarts each, 60 turns, $4) vs three on the model-aware ceiling (none, 45 turns, $3)
  const PIVOT = Date.parse("2026-10-20T00:00:00Z"), SLUG = "Own/Repo";
  const lane = (turns, restarts, cost) => [start("2026-10-01T00:00:00Z", SLUG), att("implement", { trigger: "build", turns, cost_usd: cost - restarts * 0.5 }),
    ...Array.from({ length: restarts }, () => att("implement", { trigger: "context_restart", turns: 0, cost_usd: 0.5 })), term("merged", "merged", { turns: { size: "M" } })];
  it("the compare report shows restarts/merge, turns/merge and $/merge falling after the change", async () => {
    const root = tmpDir("eff-5829-root-"), runs = tmpDir("eff-5829-runs-");
    const batch = (id, created, rows) => { mkdirSync(join(root, id), { recursive: true }); writeFileSync(join(root, id, "plan.json"), JSON.stringify({ v: 1, id, repo: SLUG, created })); writeFileSync(join(root, id, "report.json"), JSON.stringify({ rows })); };
    batch("pre", "2026-10-18T00:00:00Z", [1, 2, 3].map((issue) => ({ issue, outcome: "merged" })));
    batch("post", "2026-10-21T00:00:00Z", [4, 5, 6].map((issue) => ({ issue, outcome: "merged" })));
    const logs = { 1: lane(60, 2, 4), 2: lane(60, 2, 4), 3: lane(60, 2, 4), 4: lane(45, 0, 3), 5: lane(45, 0, 3), 6: lane(45, 0, 3) };
    for (const [n, evs] of Object.entries(logs)) writeFileSync(runLogPath(runs, Number(n), SLUG), evs.map((e) => JSON.stringify(e)).join("\n") + "\n");
    const c = await compareEfficiency({ batchRoot: root, runsDir: runs, repo: SLUG, pivot: PIVOT, now: PIVOT + 3 * DAY });
    assert.deepEqual([c.pre.context_restarts_per_merge, c.post.context_restarts_per_merge], [2, 0]);
    assert.deepEqual([c.pre.turns_per_merge, c.post.turns_per_merge], [60, 45]);
    assert.deepEqual([c.pre.usd_per_merge, c.post.usd_per_merge], [4, 3]);
    assert.deepEqual([c.delta.context_restarts_per_merge, c.delta.turns_per_merge, c.delta.usd_per_merge], [-2, -15, -1]);
    const lines = formatCompareLines(c);
    assert.match(lines[1], /restarts\/merge 2\.00, \$\/merge \$4\.00/);
    assert.match(lines[2], /restarts\/merge 0\.00, \$\/merge \$3\.00/);
    assert.match(lines[3], /restarts\/merge -2\.00, \$\/merge -1\.00/);
  });
});
