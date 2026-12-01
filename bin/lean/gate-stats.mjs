// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Gate block-rate ledger (#6208): `~/.forge/gate-stats/<gate>.jsonl` holds one row per gate verdict
 * `{gate, outcome: "pass"|"block", truePositive: true|false|null, issue, at}`. `truePositive` is true when the block caught a
 * defect a fix or a human confirmed, false when it was overridden or wrong, null when unknown. A gate with no true positive in
 * the window is a delete candidate (NORTHSTAR.md non-negotiable 4: a gate must mean something). Recording is observational and
 * best-effort: it never throws, so it cannot change a gate decision. Run `node bin/lean/gate-stats.mjs` for the report.
 */
import * as nodeFs from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { safeSegment } from "./ledger.mjs";

export const gateStatsRoot = () => join(homedir(), ".forge", "gate-stats");
export const GATE_WINDOW_DAYS = 30;
const DAY_MS = 86400000;

/** Append one verdict row; returns true when written, false on any failure or invalid input. */
export function recordGateVerdict({ gate, outcome, truePositive = null, issue = null, at = Date.now(), root = gateStatsRoot(), fs = nodeFs } = {}) {
  try {
    if (!gate || (outcome !== "pass" && outcome !== "block")) return false;
    const row = { gate: String(gate), outcome, truePositive: typeof truePositive === "boolean" ? truePositive : null, issue: issue ?? null, at: Number(at) };
    fs.mkdirSync(root, { recursive: true });
    fs.appendFileSync(join(root, `${safeSegment(gate)}.jsonl`), JSON.stringify(row) + "\n");
    return true;
  } catch { return false; }
}

/** Rows of every gate (or `gate`) within `windowDays` of `now`; malformed lines are skipped. */
export function readGateRows({ gate = null, now = Date.now(), windowDays = GATE_WINDOW_DAYS, root = gateStatsRoot(), fs = nodeFs } = {}) {
  let names = [];
  try { names = gate ? [`${safeSegment(gate)}.jsonl`] : fs.readdirSync(root).filter((f) => f.endsWith(".jsonl")); } catch { return []; }
  const out = [];
  for (const f of names) {
    let text = "";
    try { text = String(fs.readFileSync(join(root, f), "utf8")); } catch { continue; }
    for (const line of text.split("\n")) {
      try {
        const r = JSON.parse(line);
        if (r && typeof r.gate === "string" && (r.outcome === "pass" || r.outcome === "block") && Number.isFinite(r.at) && now - r.at <= windowDays * DAY_MS) out.push(r);
      } catch { /* not a row */ }
    }
  }
  return out;
}

/** {runs, blocks, blockRate, truePositives, tpRate}: tpRate is true positives per block (0 when none blocked). */
export function gateRates(rows) {
  const rs = Array.isArray(rows) ? rows : [];
  const blocks = rs.filter((r) => r.outcome === "block").length;
  const truePositives = rs.filter((r) => r.outcome === "block" && r.truePositive === true).length;
  return { runs: rs.length, blocks, blockRate: rs.length ? blocks / rs.length : 0, truePositives, tpRate: blocks ? truePositives / blocks : 0 };
}

/** Per-gate rates over the window, sorted by gate name; `candidate` is true when the gate has no true positive in it. */
export function gateReport(opts = {}) {
  const by = new Map();
  for (const r of readGateRows(opts)) by.set(r.gate, [...(by.get(r.gate) ?? []), r]);
  return [...by].sort(([a], [b]) => a.localeCompare(b)).map(([gate, rows]) => { const s = gateRates(rows); return { gate, ...s, candidate: s.truePositives === 0 }; });
}

/** Gates with zero true positives in the window: the delete list. */
export const deleteCandidates = (opts = {}) => gateReport(opts).filter((g) => g.candidate);

export function formatGateReport(report, { windowDays = GATE_WINDOW_DAYS } = {}) {
  const pct = (x) => `${Math.round(x * 100)}%`;
  const lines = [`Gate ledger, last ${windowDays} days (NORTHSTAR non-negotiable 4: a gate must mean something)`];
  if (!report.length) lines.push("no gate verdicts recorded");
  for (const g of report) lines.push(`${g.gate}: runs=${g.runs} blocks=${g.blocks} block_rate=${pct(g.blockRate)} true_positives=${g.truePositives} tp_rate=${pct(g.tpRate)}${g.candidate ? " DELETE-CANDIDATE" : ""}`);
  return lines.join("\n");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) console.log(formatGateReport(gateReport()));
