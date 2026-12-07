// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6562: the engine-built contract skeleton. Pure helpers: the issue is cut into quotable spans (the planner names a span id and the
// engine fills the quote), every deliver requirement gets a blank test_plan row, and repro_test.command is derived from the test runner.
import { norm, inIssue, MIN_QUOTE_CHARS } from "./conformance.mjs";

const ITEM_PREFIX_RE = /^\s*(?:[-*+]\s+)?(?:\[[ xX]\]\s+)?(?:\d+[.)]\s+)?/;
const str = (v) => typeof v === "string";
const blank = (v) => !str(v) || !v.trim();
const SPAN_ID_RE = /^S\d+$/;
const SPAN_PROMPT_MAX = 120, SPAN_TEXT_MAX = 160;

/**
 * Cut the issue text into quotable spans: each line or list item (table rows split into cells, fenced code line by line, comments dropped),
 * then each sentence of a multi-sentence line. A span is at least MIN_QUOTE_CHARS long and verbatim in the issue (inIssue). Ids are S1..Sn.
 * @returns {{id:string,text:string}[]}
 */
export function segmentSpans(issueText) {
  let text = String(issueText ?? ""), prev;
  do { prev = text; text = text.replace(/<!--[\s\S]*?-->/g, ""); } while (text !== prev); // to a fixed point: `<!<!-- x -->-->` must not leave `<!--`
  text = text.replace(/<!--[\s\S]*$/, ""); // an unterminated comment hides the rest
  const seen = new Set(), spans = [];
  const add = (raw) => {
    const t = raw.trim();
    const n = norm(t);
    if (n.length < MIN_QUOTE_CHARS || seen.has(n) || !inIssue(t, text)) return;
    seen.add(n);
    spans.push({ id: `S${spans.length + 1}`, text: t });
  };
  let fenced = false;
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) { fenced = !fenced; continue; }
    if (fenced) { add(line); continue; }
    if (/^\s*\|?[\s:|-]+\|?\s*$/.test(line) && line.includes("-")) continue; // table separator row
    if (/^\s*\|.*\|\s*$/.test(line)) { for (const cell of line.trim().slice(1, -1).split("|")) add(cell); continue; }
    const l = line.replace(ITEM_PREFIX_RE, "").trim();
    if (!l) continue;
    add(l);
    const parts = l.split(/(?<=[.!?])\s+/);
    if (parts.length > 1) for (const p of parts) add(p);
  }
  return spans;
}

/** The plan-prompt block listing the spans ("" when there are none); long spans are cut for display only (the engine fills the full text). */
export function spanPromptBlock(spans) {
  if (!Array.isArray(spans) || !spans.length) return "";
  const shown = spans.slice(0, SPAN_PROMPT_MAX).map((s) => `${s.id}: ${s.text.length > SPAN_TEXT_MAX ? `${s.text.slice(0, SPAN_TEXT_MAX)}…` : s.text}`);
  return `\n\nIssue spans (a requirement names one as "span":"S<n>"; the engine fills its verbatim quote; add or drop requirements only by span id):\n${shown.join("\n")}${spans.length > SPAN_PROMPT_MAX ? `\n(+${spans.length - SPAN_PROMPT_MAX} more spans: write "quote" verbatim for those)` : ""}`;
}

/** A requirement with a known "span" id and no verbatim quote gets the span's text; the span key is consumed. @returns {number} requirements filled */
export function resolveSpans(c, spans) {
  if (!Array.isArray(c?.requirements) || !Array.isArray(spans) || !spans.length) return 0;
  const byId = new Map(spans.map((s) => [s.id, s.text]));
  let n = 0;
  for (const r of c.requirements) {
    if (!r || typeof r !== "object" || !str(r.span)) continue;
    const id = r.span.trim().toUpperCase();
    if (!SPAN_ID_RE.test(id) || !byId.has(id)) continue;
    delete r.span;
    r.quote = byId.get(id);
    n++;
  }
  return n;
}

/** Append a blank test_plan row for each deliver requirement without one (the planner fills proof/level/level_reason/repro/command). @returns {number} rows added */
export function fillTestPlanRows(c) {
  if (!Array.isArray(c?.requirements)) return 0;
  if (c.test_plan == null) c.test_plan = [];
  if (!Array.isArray(c.test_plan)) return 0;
  let n = 0;
  for (const r of c.requirements) {
    if (r?.disposition !== "deliver" || !str(r.id) || c.test_plan.some((t) => t?.requirement === r.id)) continue;
    c.test_plan.push({ requirement: r.id, proof: "", level: "", level_reason: "", repro: "", command: "" });
    n++;
  }
  return n;
}

const RUNNER_DEFAULTS = { py: "pytest", mjs: "node --test", cjs: "node --test", js: "node --test", ts: "npx vitest run", tsx: "npx vitest run", jsx: "npx vitest run" };
const cleanPath = (p) => p.trim().replace(/^\.\//, "");
/**
 * The bare test command for repro_test {path,id}: forge.yaml verification.test_runners (longest path prefix) else the extension's default
 * (pytest path::id, node --test --test-name-pattern, vitest -t). null when a command is already set, the path is blank or the id has a quote.
 */
export function deriveReproCommand(repro, testRunners = null) {
  if (!repro || typeof repro !== "object" || Array.isArray(repro) || blank(repro.path) || !blank(repro.command)) return null;
  const path = cleanPath(repro.path), id = str(repro.id) ? repro.id.trim() : "";
  if (/['"\s]/.test(path) || /['"]/.test(id)) return null;
  const ext = (path.match(/\.([a-z]+)$/i)?.[1] ?? "").toLowerCase();
  const entries = Object.entries(testRunners && typeof testRunners === "object" ? testRunners : {}).filter(([k, v]) => k && str(v) && v.trim())
    .map(([k, v]) => [k.replace(/^\.?\/+|\/+$/g, ""), v.trim()]).filter(([k]) => path === k || path.startsWith(`${k}/`)).sort((a, b) => b[0].length - a[0].length);
  const runner = entries[0]?.[1] ?? RUNNER_DEFAULTS[ext];
  if (!runner) return null;
  if (ext === "py") return id ? `${runner} ${path}::${id}` : `${runner} ${path}`;
  if (!id) return `${runner} ${path}`;
  if (/^node --test/.test(runner)) return `${runner} --test-name-pattern='${id}' ${path}`;
  if (/vitest|jest/.test(runner)) return `${runner} ${path} -t '${id}'`;
  return `${runner} ${path}`;
}
