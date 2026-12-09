// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6770: `stats --experiment thin-vs-current --by class`, escape_rate, the thin-lane rates, `until:` expiry and `--require-met`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseExperiment, EXPERIMENT_METRICS, parseTargetText } from "../experiment.mjs";
import { mapRecord } from "../engine/telemetry-seam.mjs";
import { runsFromRecords } from "../stats/github-source.mjs";
import { experimentReport, renderExperiment, outcomeRates, exitMetricFails } from "../stats/experiment.mjs";
import { parseArgs, experimentExit, runStats } from "../stats/index.mjs";

const SEC = { id: "thin-vs-current", arms: "current,thin", metrics: "merge_rate,usd_median,zero_rework_rate,escape_rate,no_oracle_rate,thin_stuck_rate,dispute_rate", min_n: "3", until: "2026-12-01", exit_metric: "thin.merge_rate>=0.9xcurrent" };
const NOW = Date.parse("2026-12-09T00:00:00Z");
let seq = 100;
const run = (arm, cls, o = {}) => ({ finished: true, experiment: "thin-vs-current", arm, repo: "o/r", issue: ++seq, reason: "merged", wallMs: 1000, version: "1.0.0", endTs: "2026-11-01T00:00:00Z",
  issueClass: cls, laneMode: arm === "thin" ? "thin" : "current", phases: { implement: { cr: 0, out: 0, usd: 1, ms: 1, attempts: 1 } },
  builderAttempts: [{ attempt: 1, trigger: "build", restart_of: null, cost_usd: 1 }], usageEvents: 1, ...o });
const fixture = () => [
  ...[1, 2, 3, 4].map(() => run("current", "bug")), ...[1, 2, 3, 4].map(() => run("thin", "bug")),
  ...[1, 2, 3].map(() => run("current", "feature")), run("thin", "feature"), // thin/feature is below min n
];

test("#6770 the new metrics are declarable and parse as targets; the default set is unchanged", () => {
  for (const k of ["merge_rate", "zero_rework_rate", "escape_rate", "no_oracle_rate", "thin_stuck_rate", "dispute_rate"]) assert.ok(EXPERIMENT_METRICS.includes(k), k);
  const e = parseExperiment({ ...SEC, targets: "thin.escape_rate<=1.2xcurrent,thin.no_oracle_rate<=0.3" });
  assert.equal(e.targets.length, 2); assert.equal(e.until, "2026-12-01");
  assert.deepEqual(parseExperiment({ id: "x", arms: "a,b" }).metrics, ["usd_median", "wall_p50_ms", "first_pass_rate", "needs_human_rate"]);
  assert.equal(parseExperiment({ ...SEC, targets: "thin.bogus_rate<=1" }), null);
  assert.deepEqual(parseTargetText("thin.merge_rate>=0.9xcurrent"), { arm: "thin", metric: "merge_rate", op: ">=", limit: 0.9, vs: "current", text: "thin.merge_rate>=0.9xcurrent" });
  assert.equal(parseTargetText("merged more often"), null);
});

test("#6770 --by class: per class and arm merge_rate, usd_median, wall_p50_ms, zero_rework_rate, escape_rate; n/a below min n", () => {
  const e = parseExperiment(SEC), rs = fixture(), esc = new Map(rs.map((r, i) => [r.issue, i === 4])); // one thin/bug escape
  const r = experimentReport(rs, e, { byClass: true, escapes: esc, now: NOW });
  assert.deepEqual(Object.keys(r.by_class), ["bug", "feature"]);
  const bug = r.by_class.bug;
  assert.equal(bug.current.n, 4); assert.equal(bug.current.merge_rate, 1); assert.equal(bug.current.usd_median, 1); assert.equal(bug.current.wall_p50_ms, 1000); assert.equal(bug.current.zero_rework_rate, 1);
  assert.equal(bug.current.escape_rate, 0); assert.equal(bug.thin.escape_rate, 0.25);
  assert.equal(r.by_class.feature.thin.n, 1);
  for (const k of ["merge_rate", "usd_median", "wall_p50_ms", "zero_rework_rate", "escape_rate"]) assert.equal(r.by_class.feature.thin[k], null, `${k} below min n`);
  assert.match(renderExperiment(r), /\| thin \| 1 \| n\/a \| n\/a/);
  assert.ok(!("by_class" in experimentReport(rs, e, { now: NOW })), "no class table unless asked");
});

test("#6770 escape_rate is n/a without escape data, and an unmatured merge is not counted", () => {
  const e = parseExperiment(SEC), rs = fixture().filter((x) => x.issueClass === "bug");
  assert.equal(experimentReport(rs, e, { now: NOW }).arms.thin.escape_rate, null);
  const esc = new Map(rs.map((x) => [x.issue, true]));
  assert.equal(outcomeRates(rs, { minN: 3, escapes: esc, now: NOW }).escape_rate, 1);
  assert.equal(outcomeRates(rs.map((x) => ({ ...x, endTs: "2026-12-05T00:00:00Z" })), { minN: 3, escapes: esc, now: NOW, days: 14 }).escape_rate, null);
});

test("#6770 no_oracle, thin_stuck and dispute rates are over the thin runs only", () => {
  const rs = [run("thin", "bug", { thinFallback: "no_oracle", thinDisputes: 0 }), run("thin", "bug", { thinStop: "no_new_best", thinDisputes: 2 }),
    run("thin", "bug", { thinStop: "no_ruling", thinDisputes: 1 }), run("thin", "bug", { thinDisputes: 0 }), run("current", "bug")];
  const m = outcomeRates(rs, { minN: 2 });
  assert.equal(m.no_oracle_rate, 0.25); assert.equal(m.thin_stuck_rate, 0.25); assert.equal(m.dispute_rate, 0.5);
  assert.equal(outcomeRates([run("current", "bug"), run("current", "bug")], { minN: 1 }).no_oracle_rate, null);
});

test("#6770 a past until reports expired; --require-met exits 1 unless the exit metric is met", () => {
  const e = parseExperiment(SEC), rs = fixture();
  const past = experimentReport(rs, e, { now: NOW });
  assert.equal(past.expired, true); assert.equal(past.until, "2026-12-01");
  assert.equal(past.exit_metric_met, true); // thin merge_rate 1 >= 0.9 x current merge_rate 1
  assert.equal(experimentExit({ requireMet: true }, { ...past, targets_met: true }), 0);
  const missed = experimentReport(rs.map((x) => (x.arm === "thin" ? { ...x, reason: "needs-human" } : x)), e, { now: NOW });
  assert.equal(missed.exit_metric_met, false);
  assert.equal(experimentExit({ requireMet: true }, { ...missed, targets_met: true }), 1);
  assert.match(renderExperiment(missed), /EXPIRED/);
  const live = experimentReport(rs, e, { now: Date.parse("2026-11-30T00:00:00Z") });
  assert.equal(live.expired, false);
  assert.equal(experimentReport(rs, e, { now: Date.parse("2026-12-01T12:00:00Z") }).expired, false, "a bare date runs to the end of that day");
  const noExit = experimentReport(rs, parseExperiment({ ...SEC, exit_metric: "" }), { now: NOW });
  assert.equal(noExit.exit_metric_met, null); assert.equal(exitMetricFails(noExit), true, "expired with no met exit metric");
  assert.equal(exitMetricFails(experimentReport(rs, parseExperiment({ ...SEC, exit_metric: "", until: "" }), { now: NOW })), false, "no until, no exit metric: today's behaviour");
  assert.equal(parseExperiment({ ...SEC, exit_metric: "see the doc" }), null, "#6778: an unreadable exit metric is rejected at load");
});

test("#6770 the seam and the github source carry issue_class, lane_mode and the thin fields to the report", () => {
  const t = mapRecord({ event: "RUN_TERMINAL", reason: "merged", code: "ok", issue_class: "bug", lane_mode: "thin", thin_fallback: "no_oracle", thin_stop: null, thin_disputes: 2, thin_probes_kept: 3, thin_rounds: 4 }, 5).payload;
  assert.deepEqual([t.issue_class, t.lane_mode, t.thin_fallback, t.thin_disputes, t.thin_rounds], ["bug", "thin", "no_oracle", 2, 4]);
  assert.ok(!("thin_stop" in t));
  const runs = runsFromRecords([{ event: "run_terminal", repo: "o/r", issue: 1, run: "a", ts: "2026-01-01T00:01:00Z", reason: "merged", experiment: "e", arm: "thin", ...t }]);
  assert.deepEqual([runs[0].issueClass, runs[0].laneMode, runs[0].thinFallback, runs[0].thinDisputes], ["bug", "thin", "no_oracle", 2]);
});

test("#6770 forgedock stats --experiment --by class --json end to end; --require-met exits 1 on an expired, missed experiment", async () => {
  assert.equal(parseArgs(["--experiment", "x", "--by", "class", "--days", "30"]).by, "class");
  assert.throws(() => parseArgs(["--by", "class"]), /needs --experiment/);
  assert.throws(() => parseArgs(["--experiment", "x", "--by", "other"]), /version or class/);
  const e = parseExperiment(SEC);
  const rs = fixture(), local = rs.map((x) => ({ ...x, source: "local" }));
  let escDays = null;
  const deps = { gh: async () => "[]", env: {}, releaseTimes: [], experiment: e, localRuns: local, now: () => NOW,
    gatherEscapes: async (a) => { escDays = a.windowDays; return { records: rs.filter((x) => x.arm === "thin").map((x, i) => ({ pr: i, issue: x.issue, escaped: i === 0 })) }; } };
  const realOut = process.stdout.write, realErr = process.stderr.write;
  let out = "";
  process.stdout.write = (c) => { out += c; return true; }; process.stderr.write = () => true;
  try {
    const base = ["--experiment", "thin-vs-current", "--by", "class", "--repo", "o/r", "--no-cache", "--json"];
    assert.equal(await runStats(base, deps), 0);
    const q = JSON.parse(out).query.experiment;
    assert.equal(escDays, 14);
    assert.equal(q.expired, true);
    assert.equal(q.by_class.bug.thin.escape_rate, 0.25); assert.equal(q.by_class.bug.current.escape_rate, null, "no escape record for current-lane issues");
    assert.equal(q.by_class.feature.thin.merge_rate, null);
    out = "";
    const unread = { ...deps, gatherEscapes: async () => ({ records: rs.filter((x) => x.arm === "thin").map((x, i) => ({ pr: i, issue: x.issue, escaped: false, unchecked: i < 2 })), unchecked: { prs: 2, truncated: true } }) };
    assert.equal(await runStats(base, unread), 0); // #6778: unread PRs are counted, not folded into "no escape"
    const qu = JSON.parse(out).query.experiment;
    assert.deepEqual(qu.escape_unchecked, { prs: 2, truncated: true });
    assert.match(renderExperiment(qu), /2 lane PR\(s\) not checked/);
    out = "";
    const known = { ...deps, gatherEscapes: async () => ({ records: rs.filter((x) => x.arm === "thin").map((x, i) => ({ pr: i, issue: x.issue, escaped: i === 0, unchecked: i < 2 })), unchecked: { prs: 2, truncated: false } }) };
    assert.equal(await runStats(base, known), 0); // #6784: an unchecked PR with a known escape counts in numerator and denominator; an unchecked non-escape in neither
    const qk = JSON.parse(out).query.experiment;
    assert.equal(qk.by_class.bug.thin.escape_rate, 1 / 3, "1 known escape of 3 counted PRs (the unchecked non-escape is out of the denominator)");
    out = "";
    assert.equal(await runStats([...base, "--require-met"], { ...deps, localRuns: local.map((x) => (x.arm === "thin" ? { ...x, reason: "needs-human" } : x)) }), 1);
    out = "";
    assert.equal(await runStats([...base, "--days", "30"], deps), 0); assert.equal(escDays, 30);
  } finally { process.stdout.write = realOut; process.stderr.write = realErr; }
});
