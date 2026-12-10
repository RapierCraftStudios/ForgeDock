// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #6724: `forgedock stats --experiment flow-ab`: per flow type, the flow arm against the fixed arm on firstPassOf rate, rounds, cost per
 * merge, wall time and escapes, from the FLOW_SELECTED / FLOW_TERMINAL run-log events. Each metric is null below minN lanes of the cell.
 * `escapes` is a Map issue -> escaped (stats escapes), or null: escape_rate is then null.
 */
import { LIVE_TYPES, killSwitch } from "../flow/ab.mjs";

const ARMS = ["fixed", "flow"];

/** The escape-linker cache records (readEscapeRecords: PR -> {issue, escaped}) as a Map issue -> escaped, or null when none carries an issue. */
export function escapesFromCache(records) {
  const m = new Map();
  for (const v of records?.values?.() ?? []) if (v?.issue != null) m.set(Number(v.issue), m.get(Number(v.issue)) === true || v.escaped === true);
  return m.size ? m : null;
}
const rate = (hit, n, minN) => (n > 0 && n >= minN ? hit / n : null);
const mean = (xs, minN) => (xs.length && xs.length >= minN ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const median = (xs, minN) => { if (!xs.length || xs.length < minN) return null; const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const num = (x) => typeof x === "number" && Number.isFinite(x);

/** logs: event arrays, one per lane. A lane counts once it has a FLOW_SELECTED and a FLOW_TERMINAL. */
export function flowLanes(logs, escapes = null) {
  const lanes = [];
  for (const events of logs ?? []) {
    const s = [...events].reverse().find((e) => e?.event === "FLOW_SELECTED"), t = [...events].reverse().find((e) => e?.event === "FLOW_TERMINAL");
    if (!s || !t) continue;
    const merged = t.outcome === "merged";
    lanes.push({ issue: s.issue, type: s.type ?? s.workflow, arm: s.arm ?? "fixed", merged, escaped: merged && escapes?.has(Number(s.issue)) ? escapes.get(Number(s.issue)) === true : null,
      firstPass: typeof t.first_pass === "boolean" ? t.first_pass : null, rounds: num(t.rounds) ? t.rounds : null, usd: num(t.usd) ? t.usd : null, wallMs: num(t.wall_ms) ? t.wall_ms : null });
  }
  return lanes;
}

function cell(rs, minN) {
  const fp = rs.filter((r) => r.firstPass != null), merged = rs.filter((r) => r.merged), known = merged.filter((r) => r.escaped != null);
  const usd = merged.filter((r) => r.usd != null);
  return { n: rs.length, first_pass_rate: rate(fp.filter((r) => r.firstPass).length, fp.length, minN), rounds: mean(rs.filter((r) => r.rounds != null).map((r) => r.rounds), minN),
    usd_per_merge: usd.length && merged.length >= minN ? usd.reduce((a, r) => a + r.usd, 0) / usd.length : null, wall_p50_ms: median(rs.filter((r) => r.wallMs != null).map((r) => r.wallMs), minN),
    escape_rate: rate(known.filter((r) => r.escaped).length, known.length, minN) };
}

export function flowAbReport(logs, { minN = 10, escapes = null } = {}) {
  const lanes = flowLanes(logs, escapes);
  const types = Object.fromEntries([...new Set(lanes.map((l) => l.type))].sort().map((t) => [t, Object.fromEntries(ARMS.map((a) => [a, cell(lanes.filter((l) => l.type === t && l.arm === a), minN)]))]));
  return { id: "flow-ab", minN, total: lanes.length, types, killed: killSwitch(lanes), live_types: [...LIVE_TYPES] };
}

const fmt = (v) => (v == null ? "n/a" : Number.isInteger(v) ? String(v) : v.toFixed(2));
export function renderFlowAb(r) {
  if (!r.total) return "No flow-ab lanes found (flow.mode is not ab, or no lane has finished yet).";
  const keys = ["n", "first_pass_rate", "rounds", "usd_per_merge", "wall_p50_ms", "escape_rate"], line = (c) => `| ${c.join(" | ")} |`;
  const rows = Object.entries(r.types).flatMap(([t, arms]) => ARMS.map((a) => line([t, a, ...keys.map((k) => fmt(arms[a][k]))])));
  return [`Experiment flow-ab (min n ${r.minN}; n/a below it)`, line(["type", "arm", ...keys]), line(["---", "---", ...keys.map(() => "---")]), ...rows, `kill switch: ${r.killed.length ? `reverted to fixed: ${r.killed.join(", ")}` : "no type reverted"}`].join("\n");
}
