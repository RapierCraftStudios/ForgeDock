// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #6423: contextual Thompson-sampling router for the builder tier (`builder_routing_large_ab: contextual`). It only chooses between the
 * existing tiers (mid, top): no new spend. Pure and deterministic for a given (outcomes, context, seed, now, cfg): no I/O except readOutcomes.
 *
 * Context: repo x class (small|large|other) x kind (bug|feature|other from labels or title). Every repo has these signals; no repo-specific
 * feature. A context with fewer than minSample outcomes in either arm merges into its parent (repo x class, then repo) until both arms have enough.
 * Reward per lane: zero-rework merge 1, merge with rework 0.5, else 0. Each arm keeps a Beta posterior (prior 1,1) over rewards, every outcome
 * weighted by 0.5^(age / halfLifeDays), warm-started from the run logs. P(mid) is the probability that mid's posterior sample beats top's
 * (a fixed-seed Monte Carlo), nudged 0.1 toward the cheaper arm when the posterior means are within TIE of each other, then clipped into
 * [floor, 1 - floor]. The arm is the same sha256(seed) draw as routing.mjs inLargeAb against that probability, so it is reproducible and the
 * logged propensity is exact.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { runLogKey } from "../engine/runlog.mjs";

export const CTX_DEFAULTS = Object.freeze({ mode: "shadow", floor: 0.1, minSample: 15, halfLifeDays: 14 });
export const CONTEXTUAL_POLICY = "builder_contextual@1";
const DRAWS = 2000, TIE = 0.02, TIE_NUDGE = 0.1;
const r4 = (x) => Math.round(x * 1e4) / 1e4;
const pos = (v, d) => { const n = String(v ?? "").trim() === "" ? NaN : Number(v); return Number.isFinite(n) && n > 0 ? n : d; };

/** {mode: shadow|on, floor in (0, 0.5), minSample, halfLifeDays}: anything invalid is its default (an unknown mode is shadow, never on). */
export function parseContextual({ mode, floor, minSample, halfLifeDays } = {}) {
  const f = pos(floor, CTX_DEFAULTS.floor);
  return { mode: String(mode ?? "").trim().toLowerCase() === "on" ? "on" : "shadow", floor: f < 0.5 ? f : CTX_DEFAULTS.floor, minSample: Math.max(1, Math.round(pos(minSample, CTX_DEFAULTS.minSample))), halfLifeDays: pos(halfLifeDays, CTX_DEFAULTS.halfLifeDays) };
}

/** bug | feature | other from labels (strings or {name}) first, then the title; whole words only ("debugging" is not a bug). */
export function kindOf(labels, title) {
  const names = (labels ?? []).map((l) => String(typeof l === "string" ? l : l?.name ?? "").toLowerCase());
  const has = (re) => names.some((n) => re.test(n));
  if (has(/(^|[^a-z])(bug|defect|regression)([^a-z]|$)/)) return "bug";
  if (has(/(^|[^a-z])(feature|enhancement|feat)([^a-z]|$)/)) return "feature";
  const t = String(title ?? "").trim().toLowerCase();
  if (/^(fix|bug)(\(|:|\s|!)/.test(t) || /\bbug\b/.test(t)) return "bug";
  if (/^(feat|feature|add)(\(|:|\s|!)/.test(t)) return "feature";
  return "other";
}

/** The context of a lane: {repo, class: small|large|other, kind}. `cls` is the routing class (small | large; docs-config-test and the rest are other). */
export function contextOf({ repo, cls, title, labels } = {}) {
  return { repo: String(repo ?? ""), class: cls === "small" || cls === "large" ? cls : "other", kind: kindOf(labels, title) };
}

const LEVELS = ["kind", "class", "repo"];
const levelKey = (c, lvl) => (lvl === "repo" ? c.repo : lvl === "class" ? `${c.repo}|${c.class}` : `${c.repo}|${c.class}|${c.kind}`);
const inLevel = (o, c, lvl) => lvl === "repo" || (o.class === c.class && (lvl === "class" || o.kind === c.kind));

/** Reward of a lane: zero-rework merge 1, merge with rework 0.5 (also a merge whose rework is unknown), else 0. */
export const rewardOf = (merged, zeroRework) => (!merged ? 0 : zeroRework === true ? 1 : 0.5);

/** Outcomes of one repo from its run logs (`<owner>__<repo>__<issue>.jsonl`): {arm, class, kind, tsMs, reward, merged, cost, behavior, target}. */
export function readOutcomes(dir, repo) {
  const prefix = runLogKey("", repo), out = [];
  if (!repo || !existsSync(dir)) return out;
  for (const f of readdirSync(dir)) {
    if (!f.startsWith(prefix) || !f.endsWith(".jsonl") || !/^\d+$/.test(f.slice(prefix.length, -6))) continue;
    let text; try { text = readFileSync(join(dir, f), "utf8"); } catch { continue; }
    if (!text.includes("builder_arm") && !text.includes("DECISION_LOG")) continue;
    let ledger = null, behavior = null, target = null; const terms = [];
    for (const l of text.split("\n")) {
      if (!l.includes("builder_arm") && !l.includes("DECISION_LOG")) continue;
      let e; try { e = JSON.parse(l); } catch { continue; }
      if (e.event === "DECISION_LOG") {
        if (e.policy === CONTEXTUAL_POLICY) target = e.arms; // contextual propensities, shadow or live
        if (e.decision === "builder_tier") behavior = { arm: e.arm, p: e.p }; // the policy that actually routed
      } else if (e.event === "MERGE_LEDGER" && (e.builder_arm === "mid" || e.builder_arm === "top")) ledger = e;
      else if (e.event === "RUN_TERMINAL" && (e.builder_arm === "mid" || e.builder_arm === "top")) terms.push(e);
    }
    terms.forEach((t, i) => {
      const merged = t.reason === "merged", led = merged && i === terms.length - 1 ? ledger : null;
      out.push({ arm: t.builder_arm, class: t.builder_class === "large" || t.builder_class === "small" ? t.builder_class : "other", kind: typeof t.builder_kind === "string" ? t.builder_kind : null, tsMs: Date.parse(t.ts ?? ""), merged, reward: rewardOf(merged, led?.zero_rework), cost: led ? Number(led.cost_usd) || 0 : null, behavior, target });
    });
  }
  return out;
}

/** Posterior of each arm over the outcomes in one level: {mid: {a, b, n, mean, cost}, top: ...}; n counts raw outcomes, a and b the decayed Beta parameters. */
export function posteriorsOf(outcomes, ctx, lvl, { now = Date.now(), halfLifeDays = CTX_DEFAULTS.halfLifeDays } = {}) {
  const acc = { mid: { a: 1, b: 1, n: 0, c: 0, cn: 0 }, top: { a: 1, b: 1, n: 0, c: 0, cn: 0 } };
  for (const o of outcomes ?? []) {
    const p = acc[o?.arm];
    if (!p || !inLevel(o, ctx, lvl)) continue;
    const age = Number.isFinite(o.tsMs) ? Math.max(0, now - o.tsMs) / 86400000 : 0, w = 0.5 ** (age / halfLifeDays);
    p.a += w * o.reward; p.b += w * (1 - o.reward); p.n++;
    if (o.merged && o.cost != null) { p.c += o.cost; p.cn++; }
  }
  return Object.fromEntries(Object.entries(acc).map(([k, p]) => [k, { a: r4(p.a), b: r4(p.b), n: p.n, mean: r4(p.a / (p.a + p.b)), cost: p.cn ? r4(p.c / p.cn) : null }]));
}

/** The level a context decides at: the narrowest whose arms both have minSample outcomes; else the broadest (repo). */
export function resolveLevel(outcomes, ctx, { minSample = CTX_DEFAULTS.minSample, now, halfLifeDays } = {}) {
  for (const lvl of LEVELS) {
    const p = posteriorsOf(outcomes, ctx, lvl, { now, halfLifeDays });
    if (p.mid.n >= minSample && p.top.n >= minSample) return { level: lvl, posterior: p };
  }
  return { level: "repo", posterior: posteriorsOf(outcomes, ctx, "repo", { now, halfLifeDays }) };
}

const hash32 = (s) => createHash("sha256").update(String(s)).digest().readUInt32BE(0);
function prng(seed) { let a = hash32(seed); return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; }; }
function gamma(shape, rnd) { // Marsaglia-Tsang
  if (shape < 1) return gamma(shape + 1, rnd) * rnd() ** (1 / shape);
  const d = shape - 1 / 3, c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x, v;
    do { x = Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd()); v = 1 + c * x; } while (v <= 0);
    v = v * v * v; const u = rnd();
    if (Math.log(1 - u) < 0.5 * x * x + d - d * v + d * Math.log(v)) return d * v;
  }
}
const beta = (a, b, rnd) => { const x = gamma(a, rnd), y = gamma(b, rnd); return x / (x + y); };

/**
 * {arm, arms: {mid, top}, p, context, posterior, seed}: the decision for one lane. `seed` (repo#issue) fixes both the Monte Carlo and the arm draw.
 * `context` carries the lane context plus level (the level it decided at), merged_from (true when it fell back to a parent) and the arm sample sizes.
 */
export function decideContextual({ outcomes, context, seed, now = Date.now(), cfg = {} } = {}) {
  const c = parseContextual(cfg), ctx = contextOf({ repo: context?.repo, cls: context?.class, title: "", labels: [] });
  ctx.kind = context?.kind ?? "other";
  const { level, posterior } = resolveLevel(outcomes, ctx, { minSample: c.minSample, now, halfLifeDays: c.halfLifeDays });
  const rnd = prng(`${seed}|${levelKey(ctx, level)}`);
  let wins = 0;
  for (let i = 0; i < DRAWS; i++) if (beta(posterior.mid.a, posterior.mid.b, rnd) > beta(posterior.top.a, posterior.top.b, rnd)) wins++;
  let pm = wins / DRAWS;
  const { mid, top } = posterior;
  if (Math.abs(mid.mean - top.mean) < TIE && mid.cost != null && top.cost != null && mid.cost !== top.cost) pm += mid.cost < top.cost ? TIE_NUDGE : -TIE_NUDGE; // $/merge tie-break
  pm = r4(Math.min(1 - c.floor, Math.max(c.floor, pm)));
  const arm = hash32(seed) / 2 ** 32 < pm ? "mid" : "top";
  return { arm, arms: { mid: pm, top: 1 - pm }, p: arm === "mid" ? pm : 1 - pm, context: { ...ctx, level, merged_from: level !== "kind", n_mid: mid.n, n_top: top.n, mode: c.mode }, posterior, seed: String(seed) };
}

/** Per-context posteriors for a report: one row per context key (repo, repo|class, repo|class|kind) seen in the outcomes. */
export function contextPosteriors(outcomes, repo, { now = Date.now(), halfLifeDays = CTX_DEFAULTS.halfLifeDays } = {}) {
  const seen = new Map();
  for (const o of outcomes ?? []) {
    const c = { repo, class: o.class, kind: o.kind ?? "other" };
    for (const lvl of o.kind == null ? ["class", "repo"] : LEVELS) seen.set(levelKey(c, lvl), { ctx: c, lvl });
  }
  return [...seen.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, { ctx, lvl }]) => ({ context: key, ...posteriorsOf(outcomes, ctx, lvl, { now, halfLifeDays }) }));
}
