// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #5986: attempts per merged issue and per-issue engine comment count for `forgedock stats --attempts`, from the repo's local batch
 * files (state.json `attempts` ledger, report.json rows). No network, no model. The ledger counts failed lanes; the merging lane is
 * one more, so a merged-first-try issue is 1 attempt.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { listBatches } from "../lean/batch.mjs";
import { sameRepo, windowLabel } from "./efficiency.mjs";

const readJson = (f) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };
const round1 = (x) => Math.round(x * 10) / 10;
const p50 = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return round1(s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2); };

/** Per issue (latest row wins across batches): attempts for merged issues, and the engine comment count where a ledger recorded it. */
export function attemptMetrics(rows, ledgers) {
  const by = new Map();
  for (const r of rows ?? []) if (Number.isSafeInteger(r?.issue)) by.set(r.issue, r);
  const detail = [];
  for (const [n, r] of by) {
    if (r.outcome !== "merged") continue;
    const l = ledgers?.[n] ?? null;
    detail.push({ issue: n, attempts: (Number.isInteger(l?.attempts) ? l.attempts : 0) + 1, comments: Number.isInteger(l?.comments) ? l.comments : null });
  }
  const att = detail.map((d) => d.attempts), com = detail.map((d) => d.comments).filter((c) => c !== null);
  return { merged: detail.length, attempts_p50: p50(att), attempts_mean: att.length ? round1(att.reduce((a, b) => a + b, 0) / att.length) : null, attempts_max: att.length ? Math.max(...att) : null,
    comments_p50: p50(com), comments_max: com.length ? Math.max(...com) : null, detail };
}

const newRule = () => ({ stopped: 0, merged: 0, pending: 0, cost_usd: 0, minutes: 0, issues: [], false_positives: [] });
const ENDED = new Set(["merged", "needs-human", "recovering", "engine-error", "budget-exceeded", "ci-pending", "failed", "held", "invalid", "decomposed"]);
/**
 * Report-only stops from one batch's log rows (`attempts.would_stop`): per rule, the recoveries it would have stopped, what they cost
 * (the recovery's own share: its row sums the chain) and how many merged anyway (false positives). An unfinished recovery is `pending`.
 */
export function wouldStopMetrics(logRows) {
  const rules = {}, open = new Map();
  for (const d of logRows ?? []) {
    if (d?.event === "attempts.would_stop") { open.set(d.issue, d); continue; }
    const e = open.get(d?.issue);
    if (!e || d.event || !ENDED.has(d.outcome)) continue;
    if (d.outcome === "recovering" && Number(d.cost_usd) === e.prior_cost_usd) continue; // the row that announces this recovery
    open.delete(d.issue);
    for (const k of e.rules ?? []) {
      const m = rules[k] ??= newRule();
      m.stopped++; m.cost_usd += Math.max(0, (Number(d.cost_usd) || 0) - (e.prior_cost_usd || 0)); m.minutes += Math.max(0, (Number(d.minutes) || 0) - (e.prior_minutes || 0));
      m.issues.push(d.issue);
      if (d.outcome === "merged") { m.merged++; m.false_positives.push(d.issue); }
    }
  }
  for (const e of open.values()) for (const k of e.rules ?? []) (rules[k] ??= newRule()).pending++;
  return rules;
}
const readLog = (f) => { try { return readFileSync(f, "utf8").split("\n").flatMap((l) => { try { return l ? [JSON.parse(l)] : []; } catch { return []; } }); } catch { return []; } };

export function attemptsReport({ batchRoot, repo = null, windows, now = Date.now() }) {
  const batches = (existsSync(batchRoot) ? listBatches(batchRoot) : []).map((id) => {
    const dir = join(batchRoot, id), plan = readJson(join(dir, "plan.json")) ?? {};
    return { dir, plan, created: Date.parse(plan.created ?? "") };
  }).filter((b) => Number.isFinite(b.created) && (!repo || sameRepo(b.plan.repo, repo))).sort((a, b) => a.created - b.created);
  const out = {};
  for (const w of windows) {
    const inWin = batches.filter((b) => b.created <= now && now - b.created <= w), rows = [], ledgers = {}, stops = {};
    for (const b of inWin) { // oldest first: a later batch's row and ledger replace an earlier one for the same issue
      rows.push(...(readJson(join(b.dir, "report.json"))?.rows ?? []));
      Object.assign(ledgers, readJson(join(b.dir, "state.json"))?.attempts ?? {});
      for (const [k, m] of Object.entries(wouldStopMetrics(readLog(join(b.dir, "log.jsonl"))))) {
        const t = stops[k] ??= newRule();
        for (const f of Object.keys(t)) t[f] = Array.isArray(t[f]) ? [...t[f], ...m[f]] : t[f] + m[f];
      }
    }
    const { detail, ...m } = attemptMetrics(rows, ledgers);
    const capped = Object.entries(ledgers).filter(([, l]) => l?.capped).map(([n, l]) => ({ issue: Number(n), code: l.capped, usd: l.usd ?? 0, reviews: l.reviews ?? 0 })); // #7033
    out[windowLabel(w)] = { batches: inWin.length, ...m, detail, would_stop: stops, capped };
  }
  return out;
}

export function formatAttemptLines(windows) {
  return Object.entries(windows).flatMap(([w, m]) => [`attempts ${w}: ${m.batches} batch${m.batches === 1 ? "" : "es"}, ${m.merged} merged issue${m.merged === 1 ? "" : "s"}`,
    `  attempts per merged issue: ${m.attempts_mean == null ? "n/a" : `mean ${m.attempts_mean}, p50 ${m.attempts_p50}, max ${m.attempts_max}`}`,
    `  engine comments per issue: ${m.comments_p50 == null ? "n/a" : `p50 ${m.comments_p50}, max ${m.comments_max}`}`,
    ...(m.capped?.length ? [`  stopped by the issue cap: ${m.capped.map((c) => `#${c.issue} (${c.code}: $${c.usd.toFixed(2)}, ${c.reviews} reviewer sessions)`).join(", ")}`] : []),
    ...Object.entries(m.would_stop ?? {}).map(([k, s]) => `  would stop (report-only) ${k}: ${s.stopped} recover${s.stopped === 1 ? "y" : "ies"}, $${s.cost_usd.toFixed(2)}, ${Math.round(s.minutes)} min; ${s.merged} merged anyway${s.false_positives.length ? ` (${s.false_positives.map((n) => `#${n}`).join(", ")})` : ""}${s.pending ? `; ${s.pending} pending` : ""}`)]);
}
