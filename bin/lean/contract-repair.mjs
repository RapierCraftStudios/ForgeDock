// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// Deterministic contract auto-repair: fixes the engine can make without the model, run before any contract_correction attempt.
import { isNoRepro, noReproReason, linkTestPlanDeliverables } from "./conformance.mjs";
import { resolveSpans, fillTestPlanRows, deriveReproCommand } from "./skeleton.mjs";

const str = (v) => typeof v === "string";
const NOISE_EDGE_RE = /^[\s`'"]+|[\s`'"]+$/g;
/** A test id with wrapping quotes/backticks and trailing sentence punctuation removed; "no-repro..." text is only trimmed. */
function cleanTestId(repro) {
  const t = repro.replace(NOISE_EDGE_RE, "");
  return isNoRepro(t) ? t : t.replace(/[\s`'".,;:]+$/, "");
}
const rowKey = (t) => JSON.stringify(t, Object.keys(t ?? {}).sort());
const cmdOf = (v) => (v && str(v.command) && v.command.trim() ? v.command : "");

/**
 * Apply every repair the engine can make without the model (mutates `c`). Idempotent.
 * Rules: test_plan.shape (a lone row object becomes [row]), test_plan.dedupe (an identical row is dropped),
 * test_plan.repro_noise (quote/backtick/trailing punctuation around a test id), test_plan.reason (an inline or alias no-repro
 * reason moves to `reason`), test_plan.command (blank command taken from the one validate entry naming the row's test file),
 * test_plan.link (#6266: a test file named by a row becomes a deliverable linked to its requirement).
 * #6562 (engine skeleton): skeleton.span (a requirement's "span":"S<n>" becomes the issue's verbatim quote; needs `spans`), skeleton.row
 * (a blank test_plan row per deliver requirement without one; only with `fillRows`, i.e. a bug lane), skeleton.repro_command
 * (repro_test.command derived from `testRunners` or the file extension).
 * @param {object} c
 * @param {{spans?:{id:string,text:string}[], testRunners?:object|null, fillRows?:boolean}} [o]
 * @returns {Record<string, number>} counts per rule, only rules that fired
 */
export function autoRepairContract(c, { spans = null, testRunners = null, fillRows = false } = {}) {
  const counts = {}, bump = (k, n = 1) => { counts[k] = (counts[k] ?? 0) + n; };
  if (!c || typeof c !== "object" || Array.isArray(c)) return counts;
  { const n = resolveSpans(c, spans); if (n) bump("skeleton.span", n); }
  if (fillRows) { const n = fillTestPlanRows(c); if (n) bump("skeleton.row", n); }
  if (c.repro_test && typeof c.repro_test === "object") { const cmd = deriveReproCommand(c.repro_test, testRunners); if (cmd) { c.repro_test.command = cmd; bump("skeleton.repro_command"); } }
  if (c.test_plan && typeof c.test_plan === "object" && !Array.isArray(c.test_plan)) { c.test_plan = [c.test_plan]; bump("test_plan.shape"); }
  if (Array.isArray(c.test_plan)) {
    const seen = new Set(), kept = [], validate = Array.isArray(c.validate) ? c.validate : [];
    for (const t of c.test_plan) {
      if (t && typeof t === "object" && !Array.isArray(t)) {
        if (str(t.repro)) { const r = cleanTestId(t.repro); if (r !== t.repro) { t.repro = r; bump("test_plan.repro_noise"); } }
        if (isNoRepro(t.repro) && !(str(t.reason) && t.reason.trim())) {
          const reason = noReproReason(t);
          if (reason) { t.reason = reason; bump("test_plan.reason"); }
        }
        if (!(str(t.command) && t.command.trim()) && str(t.repro) && !isNoRepro(t.repro)) {
          const file = t.repro.split(/::|#/)[0].trim();
          const hits = file ? validate.filter((v) => cmdOf(v).includes(file)) : [];
          if (hits.length === 1) { t.command = cmdOf(hits[0]); bump("test_plan.command"); }
        }
        const k = rowKey(t);
        if (seen.has(k)) { bump("test_plan.dedupe"); continue; }
        seen.add(k);
      }
      kept.push(t);
    }
    c.test_plan = kept;
  }
  const links = linkTestPlanDeliverables(c);
  if (links.length) bump("test_plan.link", links.length);
  return counts;
}
