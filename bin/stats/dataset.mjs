// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #6422: `forgedock stats --export-dataset`: one leak-safe JSONL row per run (RUN_START slice) of the local run logs.
 * Prediction point: the CONTRACT_FROZEN event. Features come only from events at or before it; labels from the whole run.
 * A run with no frozen contract has null features (never a stand-in built from later events). Local files only, no model, no network.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { NON_REWORK_TRIGGERS, zeroReworkOf } from "../lean/fixround.mjs";

export const DATASET_SCHEMA_VERSION = 1;
/** The only event kinds a feature column may read, all at or before CONTRACT_FROZEN (the leak test pins this). */
export const FEATURE_EVENTS = Object.freeze(["INPUT_SNAPSHOT", "BUILDER_PREROUTE", "CONTEXT_PACK", "CONTRACT_FROZEN"]);

export const DATASET_HELP = `Dataset export: forgedock stats --export-dataset <path> [--repo <owner/repo>] [--since <date>]
  One JSONL row per run (every RUN_START of the local run logs), sorted by repo, issue, ordinal; same logs, same bytes.
  Prediction point: the run's CONTRACT_FROZEN event. Leakage rules:
    - "features" read only events at or before CONTRACT_FROZEN (INPUT_SNAPSHOT, BUILDER_PREROUTE, CONTEXT_PACK, CONTRACT_FROZEN);
    - a run with no frozen contract has features null, never a value built from later events (cost so far is not a feature);
    - "decisions" (DECISION_LOG with propensities) are the actions taken, not features: builder_tier is logged after the freeze;
    - "context_estimate_bytes" is the context pack size; CONTEXT_PREDICT is logged after the freeze and never used;
    - "labels" (terminal, merged, first_pass, rework, cost, wall) use the whole run; labels_complete is false when the log
      predates rework triggers, and then first_pass and rework fields are null.
  The ordinal numbers the runs of one issue in log order; recovery is true when the run logged RECOVERY_START.`;

function parseLog(text) {
  const out = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try { const e = JSON.parse(line); if (e && typeof e === "object") out.push(e); } catch { /* truncated line */ }
  }
  return out;
}

const num = (x) => (Number.isFinite(x) ? x : null);
const costOf = (e) => (Number.isFinite(e.cost_usd_delta) ? e.cost_usd_delta : Number.isFinite(e.cost_usd) ? e.cost_usd : 0);
const round = (x) => Math.round(x * 1e6) / 1e6;
const last = (evs, name) => [...evs].reverse().find((e) => e.event === name);

/** Features known at the freeze, from `pre` (the events up to and including CONTRACT_FROZEN); null when never frozen. */
function featuresOf(pre) {
  if (!pre) return null;
  const frozen = last(pre, "CONTRACT_FROZEN"), snap = last(pre, "INPUT_SNAPSHOT"), route = last(pre, "BUILDER_PREROUTE"), pack = last(pre, "CONTEXT_PACK");
  const { event: _e, seq: _s, ts: _t, ...snapshot } = snap ?? {};
  return {
    input_snapshot: snap ? snapshot : null,
    preroute_class: route?.class ?? null,
    preroute_reason: route?.reason ?? null,
    named_files: num(frozen.named_files),
    requirements: num(frozen.requirements),
    deferred: num(frozen.deferred),
    context_estimate_bytes: num(pack?.bytes),
    context_pack: pack ? { found: num(pack.found), items: num(pack.items), bytes: num(pack.bytes), truncated: num(pack.truncated) } : null,
  };
}

function labelsOf(ev) {
  const term = last(ev, "RUN_TERMINAL");
  const usage = ev.filter((e) => e.event === "PHASE_ATTEMPT_USAGE");
  const attempts = usage.filter((e) => e.phase === "implement");
  const legacy = !usage.length && ev.some((e) => e.event === "PHASE_COMMIT" || e.event === "PHASE_FAILED");
  const complete = !legacy && attempts.every((e) => e.trigger);
  const merged = term ? term.reason === "merged" : null;
  const triggers = complete ? attempts.map((e) => e.trigger).filter((t) => !NON_REWORK_TRIGGERS.includes(t)) : null;
  const zero = complete ? zeroReworkOf(attempts) : null;
  const a = Date.parse(ev[0].ts ?? ""), b = Date.parse(term?.ts ?? "");
  return {
    terminal_reason: term?.reason ?? null,
    terminal_code: term?.code ?? null,
    merged,
    first_pass: complete && merged != null ? (merged ? zero : false) : null,
    rework_n: triggers ? triggers.length : null,
    rework_triggers: triggers,
    total_cost_usd: round(usage.reduce((x, e) => x + costOf(e), 0)),
    rework_cost_usd: complete ? round(attempts.filter((e) => !NON_REWORK_TRIGGERS.includes(e.trigger)).reduce((x, e) => x + costOf(e), 0)) : null,
    wall_ms: num(term?.wall_ms) ?? (term && !Number.isNaN(a) && !Number.isNaN(b) ? Math.max(0, b - a) : null),
    labels_complete: complete,
  };
}

/** Rows of one log: one per RUN_START slice. `fallbackIssue`/`fallbackRepo` come from the file name / the --repo filter. */
export function datasetRows(events, { fallbackIssue = null, fallbackRepo = null } = {}) {
  const starts = events.flatMap((e, i) => (e.event === "RUN_START" ? [i] : []));
  return starts.map((s, k) => {
    const ev = events.slice(s, starts[k + 1] ?? events.length);
    const start = ev[0];
    const fz = ev.findIndex((e) => e.event === "CONTRACT_FROZEN");
    return {
      schema_version: DATASET_SCHEMA_VERSION,
      repo: start.repo ?? fallbackRepo,
      issue: start.issue ?? fallbackIssue,
      run: start.run ?? null,
      ordinal: k + 1,
      recovery: ev.some((e) => e.event === "RECOVERY_START"),
      engine_version: start.version ?? start.forge_version ?? null,
      ts: start.ts ?? null,
      frozen: fz >= 0,
      features: featuresOf(fz >= 0 ? ev.slice(0, fz + 1) : null),
      decisions: ev.filter((e) => e.event === "DECISION_LOG").map(({ decision, policy, arm, arms, p, context, seed }) => ({ decision, policy, arm, arms, p, context, seed: seed ?? null })),
      labels: labelsOf(ev),
    };
  });
}

/** All rows under `dir` (missing dir: none), filtered by repo (rows without a repo pass) and RUN_START time, in a stable order. */
export function readDatasetRows(dir, { repo = null, sinceMs = null } = {}) {
  if (!existsSync(dir)) return [];
  const rows = [];
  for (const f of readdirSync(dir).sort()) {
    if (!f.endsWith(".jsonl")) continue;
    try {
      const m = /(?:^|__)(\d+)\.jsonl$/.exec(f);
      rows.push(...datasetRows(parseLog(readFileSync(join(dir, f), "utf8")), { fallbackIssue: m ? Number(m[1]) : null }));
    } catch { /* unreadable log */ }
  }
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return rows
    .filter((r) => (repo == null || r.repo == null || r.repo === repo) && (sinceMs == null || (r.ts != null && Date.parse(r.ts) >= sinceMs)))
    .sort((a, b) => cmp(a.repo ?? "", b.repo ?? "") || cmp(Number(a.issue), Number(b.issue)) || a.ordinal - b.ordinal || cmp(a.run ?? "", b.run ?? ""));
}

export function writeDataset(path, rows) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, rows.map((r) => `${JSON.stringify(r)}\n`).join(""));
}
