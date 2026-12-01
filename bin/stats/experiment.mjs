// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * forge#4629: `forgedock stats --experiment <id>`. Finished runs tagged with the experiment id, grouped by arm; each metric
 * is null below the declared min n (release.mjs rule), a target is null when a value it needs is null, never a pass.
 * forge#5206: `applied` per arm counts runs whose recorded arm_overrides match the arm's declared ones (a mismatch: the toggle did not apply).
 */
import { aggregate } from "./aggregate.mjs";
import { releaseMetrics } from "./release.mjs";
import { benchRecord, overridesText } from "../experiment.mjs";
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

export function experimentReport(runs, exp) {
  const mine = runs.filter((r) => r.finished && r.experiment === exp.id);
  const arms = {}, byArm = {};
  for (const arm of exp.arms) {
    const rs = mine.filter((r) => r.arm === arm).map((r) => ({ ...r, version: "0.0.0" })); // one group per arm
    const g = aggregate({ runs: rs }, { minN: exp.minN }).groups[0];
    const m = g ? releaseMetrics([g], { minN: exp.minN }).versions[0] : null;
    byArm[arm] = Object.fromEntries(exp.metrics.map((k) => [k, m?.[k] ?? null]));
    const expected = overridesText(exp.overrides?.[arm]) || "none";
    arms[arm] = { n: rs.length, applied: rs.filter((r) => r.armOverrides === expected).length, ...byArm[arm], ...ipwMetrics(rs) };
  }
  const targets = Object.fromEntries(exp.targets.map((t) => [t.text, evalTarget(t, byArm)]));
  const verdicts = Object.values(targets);
  return { id: exp.id, minN: exp.minN, ...benchRecord({ source: "stats", arms, targets }),
    targets_met: verdicts.length > 0 && verdicts.every((v) => v.pass === true) };
}

const fmt = (v) => (v == null ? "n/a" : Number.isInteger(v) ? String(v) : v.toFixed(2));
export function renderExperiment(r) {
  const keys = Object.keys(Object.values(r.arms)[0] ?? {}).filter((k) => k !== "n" && k !== "applied");
  const line = (c) => `| ${c.join(" | ")} |`;
  const rows = Object.entries(r.arms).map(([a, v]) => line([a, String(v.n), `${v.applied ?? 0}/${v.n}`, ...keys.map((k) => fmt(v[k]))]));
  const tg = Object.entries(r.targets).map(([t, v]) => `${t}: ${v.pass == null ? "n/a" : v.pass ? "met" : "missed"} (${fmt(v.value)} vs ${fmt(v.limit)})`);
  return [`Experiment ${r.id} (min n ${r.minN}; n/a below it)`, line(["arm", "n", "applied", ...keys]), line(["---", "---", "---", ...keys.map(() => "---")]), ...rows, ...tg, `targets met: ${r.targets_met}`].join("\n");
}
