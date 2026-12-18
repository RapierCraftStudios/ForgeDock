// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * forge#4629: `forgedock stats --experiment <id>`. Finished runs tagged with the experiment id, grouped by arm; each metric
 * is null below the declared min n (release.mjs rule), a target is null when a value it needs is null, never a pass.
 * forge#5206: `applied` per arm counts runs whose recorded arm_overrides match the arm's declared ones (a mismatch: the toggle did not apply).
 */
import { aggregate } from "./aggregate.mjs";
import { releaseMetrics } from "./release.mjs";
import { benchRecord, overridesText, parseTargetText, EXPERIMENT_METRICS } from "../experiment.mjs";
import { zeroReworkOf } from "../lean/fixround.mjs";

const isNum = (x) => typeof x === "number" && Number.isFinite(x);

/** One target against the per-arm metrics: absolute limit, or limit x the other arm's value. */
export function evalTarget(t, byArm) {
  const value = byArm[t.arm]?.[t.metric], base = t.vs ? byArm[t.vs]?.[t.metric] : 1;
  const limit = isNum(base) ? t.limit * base : null;
  const pass = isNum(value) && isNum(limit) ? (t.op === "<=" ? value <= limit : value >= limit) : null;
  return { pass, value: isNum(value) ? value : null, limit };
}

/**
 * #6421: self-normalised inverse-propensity estimate of the per-arm outcomes: sum(y / p) / sum(1 / p) over the finished runs
 * of the arm that logged a propensity p. y is merged (0/1), zero-rework (0/1, runs where it is measurable) and $ per merge
 * (cost of merged runs, weights restricted to them). Null without logged propensities.
 */
export function ipwMetrics(rs) {
  const usd = (r) => Object.values(r.phases ?? {}).reduce((a, p) => a + (isNum(p?.usd) ? p.usd : 0), 0);
  const isMerged = (r) => r.reason === "merged", zrOf = (r) => zeroReworkOf(r.builderAttempts);
  const est = (items, y, wt) => { const den = items.reduce((a, r) => a + wt(r), 0); return items.length && den > 0 ? items.reduce((a, r) => a + y(r) * wt(r), 0) / den : null; };
  const rates = (items, wt) => ({ merge_rate: est(items, (r) => (isMerged(r) ? 1 : 0), wt),
    zero_rework_rate: est(items.filter((r) => isMerged(r) && zrOf(r) != null), (r) => (zrOf(r) ? 1 : 0), wt), usd_per_merge: est(items.filter(isMerged), usd, wt) });
  const w = rs.filter((r) => isNum(r.p) && r.p > 0), naive = rates(rs, () => 1), ipw = rates(w, (r) => 1 / r.p);
  return { naive_merge_rate: naive.merge_rate, naive_zero_rework_rate: naive.zero_rework_rate, naive_usd_per_merge: naive.usd_per_merge,
    ipw_n: w.length, ipw_merge_rate: ipw.merge_rate, ipw_zero_rework_rate: ipw.zero_rework_rate, ipw_usd_per_merge: ipw.usd_per_merge };
}

const DAY = 86400000;
/** #6770: the metrics of a per-class cell, in print order. */
export const CLASS_METRICS = ["merge_rate", "first_run_merge_rate", "usd_median", "wall_p50_ms", "zero_rework_rate", "escape_rate", "no_oracle_rate", "thin_stuck_rate", "dispute_rate"];
const STUCK_STOPS = new Set(["no_new_best", "no_commit_no_dispute"]); // thin.mjs makeStuckDetector reasons; "no_ruling" is a dispute left unruled, not a stall
const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]]));
const rate = (hit, n, minN) => (n > 0 && n >= minN ? hit / n : null);

/**
 * #6770: the outcome rates of one set of runs, each null below minN (its own n). `escapes` is a Map issue -> escaped (stats escapes,
 * joined by issue) or null when none was read: escape_rate then is null. Only merged runs whose merge is at least `days` old count
 * (an unmatured merge has had no window to escape in). The thin rates are over runs that ran the thin step (lane_mode "thin"; a
 * fallback run is one of them), so a current-lane cell is null. #6936: first_run_merge_rate is over the issues whose first run in
 * `experiment` finished (firstRunOf), merged when that first run merged.
 */
export function outcomeRates(rs, { minN = 0, escapes = null, days = 14, now = Date.now(), experiment = null } = {}) {
  const fin = rs.filter((r) => r.finished), merged = fin.filter((r) => r.reason === "merged"), thin = fin.filter((r) => r.laneMode === "thin");
  const firsts = fin.map((r) => firstRunOf(r, experiment)).filter(Boolean);
  const zr = merged.map((r) => zeroReworkOf(r.builderAttempts)).filter((x) => x != null);
  const known = escapes ? merged.filter((r) => escapes.has(Number(r.issue)) && !(Date.parse(r.endTs ?? "") > now - days * DAY)) : [];
  const dis = thin.filter((r) => isNum(r.thinDisputes));
  return {
    merge_rate: rate(merged.length, fin.length, minN),
    first_run_merge_rate: rate(firsts.filter((x) => x.reason === "merged").length, firsts.length, minN),
    zero_rework_rate: rate(zr.filter(Boolean).length, zr.length, minN),
    escape_rate: rate(known.filter((r) => escapes.get(Number(r.issue))).length, known.length, minN),
    no_oracle_rate: rate(thin.filter((r) => (r.thinFallback === "no_oracle" || r.thinFallback === "no_oracle_after_disputes")).length, thin.length, minN),
    thin_stuck_rate: rate(thin.filter((r) => STUCK_STOPS.has(r.thinStop)).length, thin.length, minN),
    dispute_rate: rate(dis.filter((r) => r.thinDisputes > 0).length, dis.length, minN),
  };
}

/**
 * #6936: the first finished run of an issue that carries `experiment` (any run when null): the earliest of `earlierRuns` and the
 * run itself. A later recovery or rerun of the same issue is not its first run, so a merge it finishes is not the arm's first-run merge.
 */
export function firstRunOf(r, experiment = null) {
  const all = [...(Array.isArray(r.earlierRuns) ? r.earlierRuns : []), { reason: r.reason, experiment: r.experiment, arm: r.arm }];
  return all.find((x) => experiment == null || x.experiment === experiment) ?? null;
}

/** One cell (an arm, or an arm within a class): n plus every metric, null below minN. */
function cellOf(rs, minN, opts) {
  const g = aggregate({ runs: rs.map((r) => ({ ...r, version: "0.0.0" })) }, { minN }).groups[0]; // one group per cell
  const m = g ? releaseMetrics([g], { minN }).versions[0] : null;
  return { n: rs.length, usd_median: m?.usd_median ?? null, wall_p50_ms: m?.wall_p50_ms ?? null, first_pass_rate: m?.first_pass_rate ?? null, needs_human_rate: m?.needs_human_rate ?? null, ...outcomeRates(rs, { minN, ...opts }) };
}

/** `until:` is an ISO date: a bare date runs to the end of that (UTC) day. */
const expiredAt = (until, now) => { const t = Date.parse(until ?? ""); return Number.isNaN(t) ? false : now > (/^\d{4}-\d{2}-\d{2}$/.test(until) ? t + DAY - 1 : t); };

/**
 * `opts`: `byClass` adds `by_class` ({class: {arm: cell}}, class = the issue's type: label, else "unclassified"); `escapes` and `days` feed
 * escape_rate; `now` is the clock for `expired`. The `exit_metric` is a target text (`thin.merge_rate>=0.9xcurrent`); an unreadable
 * one is not met. #6770: `expired` is set past `until`; `exit_metric_met` is true/false/null (null: undeclared, unreadable or n/a).
 */
export function experimentReport(runs, exp, { byClass = false, escapes = null, days = 14, now = Date.now(), escapeUnchecked = null } = {}) {
  const mine = runs.filter((r) => r.finished && r.experiment === exp.id);
  const arms = {}, byArm = {}, all = {}, o = { escapes, days, now, experiment: exp.id };
  for (const arm of exp.arms) {
    const rs = mine.filter((r) => r.arm === arm);
    all[arm] = cellOf(rs, exp.minN, o);
    byArm[arm] = Object.fromEntries(exp.metrics.map((k) => [k, all[arm][k] ?? null]));
    const expected = overridesText(exp.overrides?.[arm]) || "none";
    arms[arm] = { n: rs.length, applied: rs.filter((r) => r.armOverrides === expected).length, ...byArm[arm], ...ipwMetrics(rs) };
  }
  const targets = Object.fromEntries(exp.targets.map((t) => [t.text, evalTarget(t, all)]));
  const verdicts = Object.values(targets);
  const extra = {};
  if (byClass) {
    const classes = [...new Set(mine.map((r) => r.issueClass || "unclassified"))].sort();
    extra.by_class = Object.fromEntries(classes.map((c) => [c, Object.fromEntries(exp.arms.map((arm) => [arm, pick(cellOf(mine.filter((r) => r.arm === arm && (r.issueClass || "unclassified") === c), exp.minN, o), ["n", ...CLASS_METRICS])]))]));
  }
  const et = exp.exitMetric ? exp.targets.find((t) => t.text === exp.exitMetric) ?? parseTargetText(exp.exitMetric) : null;
  const ev = et && exp.arms.includes(et.arm) && (!et.vs || exp.arms.includes(et.vs)) && EXPERIMENT_METRICS.includes(et.metric) ? evalTarget(et, all) : null;
  const expired = expiredAt(exp.until, now);
  return { id: exp.id, minN: exp.minN, ...benchRecord({ source: "stats", arms, targets }), ...extra,
    until: exp.until ?? null, expired, exit_metric: exp.exitMetric ?? null, exit_metric_met: ev?.pass ?? null, exit_metric_value: ev?.value ?? null, exit_metric_limit: ev?.limit ?? null,
    ...(escapeUnchecked ? { escape_unchecked: escapeUnchecked } : {}),
    targets_met: verdicts.length > 0 && verdicts.every((v) => v.pass === true) };
}

/** #6770: `--require-met` also fails an experiment whose exit_metric is declared and not met, and an expired one that has no met exit metric. */
export const exitMetricFails = (r) => (r.exit_metric != null || r.expired) && r.exit_metric_met !== true;

const fmt = (v) => (v == null ? "n/a" : Number.isInteger(v) ? String(v) : v.toFixed(2));
export function renderExperiment(r) {
  const keys = Object.keys(Object.values(r.arms)[0] ?? {}).filter((k) => k !== "n" && k !== "applied");
  const line = (c) => `| ${c.join(" | ")} |`;
  const rows = Object.entries(r.arms).map(([a, v]) => line([a, String(v.n), `${v.applied ?? 0}/${v.n}`, ...keys.map((k) => fmt(v[k]))]));
  const tg = Object.entries(r.targets).map(([t, v]) => `${t}: ${v.pass == null ? "n/a" : v.pass ? "met" : "missed"} (${fmt(v.value)} vs ${fmt(v.limit)})`);
  const cls = Object.entries(r.by_class ?? {}).flatMap(([c, byArm]) => [`class ${c}`, line(["arm", "n", ...CLASS_METRICS]), ...Object.entries(byArm).map(([a, v]) => line([a, String(v.n), ...CLASS_METRICS.map((k) => fmt(v[k]))]))]);
  const life = [...(r.until ? [`until ${r.until}${r.expired ? ": EXPIRED" : ""}`] : []), ...(r.exit_metric ? [`exit metric ${r.exit_metric}: ${r.exit_metric_met == null ? "n/a" : r.exit_metric_met ? "met" : "missed"} (${fmt(r.exit_metric_value)} vs ${fmt(r.exit_metric_limit)})`] : [])];
  const unc = r.escape_unchecked, note = [...(unc?.prs ? [`escape rate: ${unc.prs} lane PR(s) not checked (reopen events unreadable)`] : []), ...(unc?.truncated ? ["escape rate: merged-PR list truncated, older lane PRs not checked"] : [])];
  return [`Experiment ${r.id} (min n ${r.minN}; n/a below it)${r.expired ? " [expired]" : ""}`, line(["arm", "n", "applied", ...keys]), line(["---", "---", "---", ...keys.map(() => "---")]), ...rows, ...cls, ...tg, ...life, ...note, `targets met: ${r.targets_met}`].join("\n");
}
