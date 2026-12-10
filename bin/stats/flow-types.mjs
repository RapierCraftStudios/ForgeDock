// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #6722: `forgedock stats --flow-types`: the issue-type mix of the classifier (FLOW_CLASSIFIED) and, per type, how the current pipeline
 * ended (the lane's last RUN_TERMINAL reason). Local run logs only, no network, no model. With a hand-label file
 * ([{issue, actual}]) it also scores agreement against the logged types (the ab gate, >= 85% on 50 issues).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readLogFile } from "../engine/runlog.mjs";
import { agreementGate } from "../flow/classify.mjs";

const OUTCOMES = ["merged", "invalid", "needs-human", "engine-error"];

/** logs: arrays of run-log events, one per lane. Latest FLOW_CLASSIFIED per lane wins. */
export function flowTypesReport(logs, { labels = null } = {}) {
  const types = {};
  const lanes = [];
  for (const events of logs ?? []) {
    const c = [...events].reverse().find((e) => e?.event === "FLOW_CLASSIFIED");
    if (!c) continue;
    const t = [...events].reverse().find((e) => e?.event === "RUN_TERMINAL");
    const outcome = t ? (OUTCOMES.includes(t.reason) ? t.reason : "other") : "running";
    const row = (types[c.type] ??= { n: 0, outcomes: {} });
    row.n++;
    row.outcomes[outcome] = (row.outcomes[outcome] ?? 0) + 1;
    lanes.push({ issue: c.issue, type: c.type, source: c.source });
  }
  const total = lanes.length;
  const mix = Object.entries(types).sort((a, b) => b[1].n - a[1].n).map(([type, r]) => ({ type, n: r.n, share: total ? r.n / total : 0, outcomes: r.outcomes }));
  const report = { total, types: mix };
  if (Array.isArray(labels)) {
    const by = new Map(lanes.map((l) => [l.issue, l.type]));
    report.agreement = agreementGate(labels.filter((l) => by.has(l.issue)).map((l) => ({ predicted: by.get(l.issue), actual: l.actual })));
  }
  return report;
}

/** Every *.jsonl run log in `dir` as event arrays; a missing dir is no runs. */
export function readFlowLogs(dir) {
  if (!existsSync(dir)) return [];
  const logs = [];
  for (const f of readdirSync(dir).sort()) if (f.endsWith(".jsonl")) { try { logs.push(readLogFile(join(dir, f))); } catch { /* unreadable log */ } }
  return logs;
}

export const readAgreementLabels = (file) => JSON.parse(readFileSync(file, "utf8"));

export function renderFlowTypes(r) {
  if (!r.total) return "No FLOW_CLASSIFIED runs found (flow.mode off, or no lane ran yet).";
  const pct = (x) => `${(x * 100).toFixed(1)}%`;
  const lines = [`Flow types (shadow classification of ${r.total} lanes)`, "| Type | n | Share | Outcomes of the current pipeline |", "| --- | --- | --- | --- |",
    ...r.types.map((t) => `| ${t.type} | ${t.n} | ${pct(t.share)} | ${Object.entries(t.outcomes).map(([k, v]) => `${k} ${v}`).join(", ")} |`)];
  if (r.agreement) lines.push(`Hand-label agreement: ${r.agreement.agree}/${r.agreement.n}${r.agreement.agreement == null ? "" : ` (${pct(r.agreement.agreement)})`}, gate ${pct(r.agreement.gate)} on ${r.agreement.min} issues: ${r.agreement.ok ? "met" : "not met"}`);
  return lines.join("\n");
}
