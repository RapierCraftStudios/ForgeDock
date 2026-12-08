// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #6739 (#6735 part 1): close on outcome. An issue may declare an outcome check in a `## Outcome` section: a re-runnable command
 * (any stats command, metrics endpoint call or measurement script), a target threshold and a window. Pure helpers, no I/O, no
 * model call, nothing repo-specific:
 *
 *   ## Outcome
 *   - Check: `curl -s https://example.test/stats | jq .success_rate`
 *   - Target: >= 0.95
 *   - Window: 7d
 *
 * `parseOutcomeSection` reads it, `verdict` judges an observed number against the target, `darkMerge` says a merge cannot
 * claim the outcome (a flag off or under 100% rollout, or a change with no behaviour change on the reported path).
 */
import { parseMinAge } from "./prefilter.mjs";

export const DEFAULT_OUTCOME_WINDOW_MS = 7 * 24 * 3600e3;
const SECTION_RE = /^#{2,3}\s*outcome\s*$/im;
const TARGET_RE = /^\s*(?:[-*+]\s*)?\**(?:target|threshold)\**\s*:\s*(<=|>=|<|>|=)\s*(-?\d+(?:\.\d+)?)\s*%?\s*$/im;
const CHECK_RE = /^\s*(?:[-*+]\s*)?\**(?:check|command|query)\**\s*:\s*`([^`\n]+)`/im;
const WINDOW_RE = /^\s*(?:[-*+]\s*)?\**window\**\s*:\s*(\S+)/im;
const FENCE_RE = /```[a-z]*\n([^\n`][^`]*?)\n```/i;

/** The outcome section of an issue body, `{run, threshold:{op, value}, windowMs}`, or null (no section, no command or no target). */
export function parseOutcomeSection(body) {
  const text = String(body ?? "");
  const head = SECTION_RE.exec(text);
  if (!head) return null;
  const rest = text.slice(head.index + head[0].length);
  const end = rest.search(/^#{1,2}\s+\S/m);
  const sec = end < 0 ? rest : rest.slice(0, end);
  const run = (CHECK_RE.exec(sec)?.[1] ?? FENCE_RE.exec(sec)?.[1] ?? "").trim();
  const t = TARGET_RE.exec(sec);
  if (!run || !t) return null;
  const win = WINDOW_RE.exec(sec);
  const windowMs = win ? parseMinAge(win[1]) : null;
  return { run, threshold: { op: t[1], value: Number(t[2]) }, windowMs: windowMs ?? DEFAULT_OUTCOME_WINDOW_MS };
}

/** `met` or `missed` for an observed number against `{op, value}`; null when the observation is not a number. */
export function verdict({ observed, threshold }) {
  if (typeof observed !== "number" || !Number.isFinite(observed) || !threshold) return null;
  const { op, value } = threshold;
  const ok = op === "<=" ? observed <= value : op === ">=" ? observed >= value : op === "<" ? observed < value : op === ">" ? observed > value : observed === value;
  return ok ? "met" : "missed";
}

const DIAG_PATH_RE = /(?:^|[/._-])(?:logs?|logging|metrics?|telemetry|diagnostics?|trace|tracing|debug)(?:[/._-]|$)/i;
const TEST_PATH_RE = /\.(?:test|spec)\.|(?:^|\/)(?:tests?|__tests__)\//;
const DOC_PATH_RE = /\.(?:md|txt)$/i;

/** Whether every changed non-test, non-doc file is a logging/metrics/telemetry/diagnostics file: no behaviour change on the reported path. */
export function diagnosticsOnly(files) {
  const code = (files ?? []).filter((f) => !TEST_PATH_RE.test(f) && !DOC_PATH_RE.test(f));
  return code.length > 0 && code.every((f) => DIAG_PATH_RE.test(f));
}

/** `modes` is activation.rolloutModes' output ([{flag, mode, live}]). A touched flag that is not live, or a diagnostics-only change, is dark. */
export function darkMerge({ modes = [], diagnostics = false } = {}) {
  const off = (modes ?? []).filter((m) => m && m.live === false).map((m) => m.flag);
  return { dark: off.length > 0 || diagnostics === true, flags: off, diagnostics: diagnostics === true };
}
