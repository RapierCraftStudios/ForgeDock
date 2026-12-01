// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Adaptive share for the builder-tier A/B (`builder_routing_large_ab: auto`). The mid share of large non-risk lanes is
 * recomputed per repo from its own run logs over a rolling window, stepped by STEP at most once per RECOMPUTE_MS (a batch
 * start, never per lane), and kept inside [min, max] with 0 < min and max < 1 so both arms keep producing data.
 *
 * Decision rule (decideShare, pure and deterministic for a given ledger):
 *   1. a arm with fewer than MIN_SAMPLE lanes in the window: hold the current share (the start share until a first move);
 *   2. mid worse than top by more than TOLERANCE on zero_rework rate or merge rate: step down;
 *   3. else mid cheaper per merge than top: step up (it is not worse on quality, and it is cheaper);
 *   4. else hold.
 * Records: RUN_TERMINAL (builder_arm, reason) gives n and the merge rate; MERGE_LEDGER (builder_arm, zero_rework, cost_usd)
 * gives the zero_rework rate and $/merge. Both come from `<runs>/<owner>__<repo>__<issue>.jsonl` of the one repo.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runLogKey } from "../engine/runlog.mjs";

export const AB_DEFAULTS = Object.freeze({ min: 0.1, max: 0.9, start: 0.5, step: 0.1, tolerance: 0.05, minSample: 15, windowDays: 14, recomputeMs: 6 * 3600 * 1000 });
const r4 = (x) => Math.round(x * 1e4) / 1e4;
const frac = (v, d) => { const n = String(v ?? "").trim() === "" ? NaN : Number(v); return Number.isFinite(n) && n > 0 && n < 1 ? n : d; };

/** {min, max, start}: each a fraction strictly inside (0,1), else its default; max below min collapses to min; start clamped into the range. */
export function parseAutoBounds({ min, max, start } = {}) {
  const lo = frac(min, AB_DEFAULTS.min), hi = Math.max(lo, frac(max, AB_DEFAULTS.max));
  return { min: lo, max: hi, start: r4(Math.min(hi, Math.max(lo, frac(start, AB_DEFAULTS.start)))) };
}

/** Per-arm metrics over run-log events ({event, ts, builder_arm, ...}) at or after sinceMs. */
export function armMetrics(events, { sinceMs = 0 } = {}) {
  const acc = { mid: { n: 0, merged: 0, ledgers: 0, zero: 0, zeroKnown: 0, cost: 0 }, top: { n: 0, merged: 0, ledgers: 0, zero: 0, zeroKnown: 0, cost: 0 } };
  for (const e of events ?? []) {
    const a = acc[e?.builder_arm];
    if (!a) continue;
    const t = Date.parse(e.ts ?? "");
    if (Number.isFinite(t) && t < sinceMs) continue;
    if (e.event === "RUN_TERMINAL") { a.n++; if (e.reason === "merged") a.merged++; }
    else if (e.event === "MERGE_LEDGER") { a.ledgers++; a.cost += Number(e.cost_usd) || 0; if (typeof e.zero_rework === "boolean") { a.zeroKnown++; if (e.zero_rework) a.zero++; } }
  }
  const out = {};
  for (const [k, a] of Object.entries(acc)) out[k] = { n: a.n, merged: a.merged, merge_rate: a.n ? r4(a.merged / a.n) : null, zero_rework_rate: a.zeroKnown ? r4(a.zero / a.zeroKnown) : null, zero_rework_n: a.zeroKnown, cost_per_merge_usd: a.ledgers ? r4(a.cost / a.ledgers) : null };
  return out;
}

/**
 * {share, prev, action: up|down|hold|insufficient, reason, mid, top}. `metrics` = armMetrics output; `prev` the current share
 * (null: the start share). Pure: the same inputs always give the same decision.
 */
export function decideShare({ metrics, prev = null, bounds = {}, minSample = AB_DEFAULTS.minSample, tolerance = AB_DEFAULTS.tolerance, step = AB_DEFAULTS.step } = {}) {
  const b = parseAutoBounds(bounds), mid = metrics?.mid ?? {}, top = metrics?.top ?? {};
  const cur = r4(Math.min(b.max, Math.max(b.min, Number.isFinite(prev) && prev != null ? prev : b.start)));
  const done = (action, reason, to) => ({ share: r4(Math.min(b.max, Math.max(b.min, to))), prev: cur, action, reason, mid, top });
  if ((mid.n ?? 0) < minSample || (top.n ?? 0) < minSample) return done("insufficient", `need ${minSample} lanes per arm (mid ${mid.n ?? 0}, top ${top.n ?? 0})`, cur);
  const dz = mid.zero_rework_rate != null && top.zero_rework_rate != null ? r4(mid.zero_rework_rate - top.zero_rework_rate) : null;
  const dm = mid.merge_rate != null && top.merge_rate != null ? r4(mid.merge_rate - top.merge_rate) : null;
  if (dz == null || dm == null) return done("insufficient", "no zero_rework or merge data for one arm", cur);
  if (dz < -tolerance || dm < -tolerance) return done("down", `mid worse than top beyond ${tolerance}: zero_rework ${dz >= 0 ? "+" : ""}${dz}, merge_rate ${dm >= 0 ? "+" : ""}${dm}`, cur - step);
  const cm = mid.cost_per_merge_usd, ct = top.cost_per_merge_usd;
  if (cm != null && ct != null && cm < ct) return done("up", `mid not worse (zero_rework ${dz >= 0 ? "+" : ""}${dz}, merge_rate ${dm >= 0 ? "+" : ""}${dm}) and cheaper ($${cm} vs $${ct} per merge)`, cur + step);
  return done("hold", "mid is not worse but not cheaper per merge", cur);
}

/** Run-log events of one repo (files `<owner>__<repo>__<issue>.jsonl`) under `dir`, only the event kinds the A/B reads. */
export function readArmEvents(dir, repo) {
  const prefix = runLogKey("", repo), out = [];
  if (!repo || !existsSync(dir)) return out;
  for (const f of readdirSync(dir)) {
    if (!f.startsWith(prefix) || !f.endsWith(".jsonl") || !/^\d+$/.test(f.slice(prefix.length, -6))) continue;
    let text; try { text = readFileSync(join(dir, f), "utf8"); } catch { continue; }
    if (!text.includes("builder_arm")) continue;
    for (const l of text.split("\n")) { if (!l.includes("builder_arm")) continue; try { const e = JSON.parse(l); if (e.event === "RUN_TERMINAL" || e.event === "MERGE_LEDGER") out.push(e); } catch { /* skip */ } }
  }
  return out;
}

const statePath = (dir, repo) => join(dir, `${runLogKey("auto", repo).replace(/__auto$/, "")}.json`);
/** The persisted auto-share state of a repo ({share, computed_at, action, reason, mid, top}) or null. */
export function readAbState(dir, repo) {
  try { const s = JSON.parse(readFileSync(statePath(dir, repo), "utf8")); return Number.isFinite(s?.share) ? s : null; } catch { return null; }
}

/**
 * The share for a lane starting now. Reads the persisted state; recomputes (and persists) only when there is none or it is
 * older than `recomputeMs`. Returns {share, changed, decision?}; `changed` is true only on a recompute that moved the share,
 * so the caller logs AB_SCALE once, not per lane.
 */
export function resolveAutoShare({ runsDir, stateDir, repo, bounds = {}, now = Date.now(), cfg = {} } = {}) {
  const o = { ...AB_DEFAULTS, ...cfg }, b = parseAutoBounds(bounds), st = readAbState(stateDir, repo);
  if (st && now - Date.parse(st.computed_at ?? "") < o.recomputeMs && Date.parse(st.computed_at ?? "") <= now) return { share: r4(Math.min(b.max, Math.max(b.min, st.share))), changed: false };
  const metrics = armMetrics(readArmEvents(runsDir, repo), { sinceMs: now - o.windowDays * 86400000 });
  const decision = decideShare({ metrics, prev: st?.share ?? null, bounds: b, minSample: o.minSample, tolerance: o.tolerance, step: o.step });
  try {
    mkdirSync(stateDir, { recursive: true });
    const p = statePath(stateDir, repo), tmp = `${p}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ share: decision.share, computed_at: new Date(now).toISOString(), window_days: o.windowDays, action: decision.action, reason: decision.reason, mid: decision.mid, top: decision.top })}\n`);
    renameSync(tmp, p);
  } catch { /* best effort: the next lane recomputes the same decision */ }
  return { share: decision.share, changed: decision.share !== decision.prev, decision };
}
