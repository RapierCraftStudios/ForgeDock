// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6692: fill the mechanical cells of the hand-off requirement matrix (file:line evidence, test id) from the frozen contract's
// deliverable links and the lane diff, so a builder round is only spent on rows the engine could not derive. Pure: no I/O.
import { isTestPath } from "./conformance.mjs";
import { requirementMatrix } from "./conformance-preflight.mjs";

/** First added line per file from a `git diff -U0` text. @returns {Map<string, number>} */
export function firstAddedLines(diff) {
  const out = new Map();
  let file = null;
  for (const line of String(diff ?? "").split("\n")) {
    const f = /^\+\+\+ b\/(.+)$/.exec(line);
    if (f) { file = f[1]; continue; }
    const h = /^@@ -\S+ \+(\d+)(?:,(\d+))?/.exec(line);
    if (h && file && !out.has(file) && h[2] !== "0") out.set(file, Number(h[1]));
  }
  return out;
}

/**
 * Fill empty evidence / validated_by on the builder's existing status rows (never a status, never a non-empty value: prose evidence
 * without a file:line gets the derived location appended). Rows with no status row or reported deferred are left to their own gates.
 * @returns {{result: object, filled: string[], unresolved: string[]}}
 */
export function prefillMatrix({ contract, result, diff = "" } = {}) {
  if (!contract || !Array.isArray(result?.requirements)) return { result, filled: [], unresolved: [] };
  const lines = firstAddedLines(diff);
  const deferred = new Set(result.requirements.filter((x) => x?.status === "deferred").map((x) => x.id));
  const rows = result.requirements.map((x) => ({ ...x }));
  const filled = [], unresolved = [];
  for (const m of requirementMatrix(contract, result)) {
    if (!m.empty.length || m.missing || deferred.has(m.id)) continue;
    const row = rows.find((x) => x?.id === m.id);
    const linked = (contract.deliverables ?? []).filter((d) => (d?.requirements ?? []).includes(m.id)).map((d) => String(d.path ?? ""));
    if (m.empty.includes("file:line evidence")) {
      const path = linked.find((p) => p && !isTestPath(p) && lines.has(p)) ?? linked.find((p) => p && lines.has(p));
      if (path) { const loc = `${path}:${lines.get(path)}`; row.evidence = m.evidence ? `${m.evidence} (${loc})` : loc; }
    }
    if (m.empty.includes("test id (validated_by)")) {
      const t = linked.find((p) => p && isTestPath(p) && lines.has(p));
      if (t) { row.validated_by = t; }
    }
    const after = requirementMatrix(contract, { requirements: rows }).find((x) => x.id === m.id);
    (after.empty.length ? unresolved : filled).push(m.id);
  }
  return { result: { ...result, requirements: rows }, filled, unresolved };
}
