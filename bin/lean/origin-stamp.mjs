// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #6414: the durable provenance annotation every created issue carries,
 *   <!-- FORGE:ORIGIN {"v":1,"by":"human|session|pipeline","phase":..,"parent":..,"run":..} -->
 * `by` is "pipeline" when a run id or phase is known, "session" under an interactive agent CLI session, else "human".
 * Pipeline code calls stampBody(body, "<phase>", {parent}); issue-create.sh calls the CLI (`node origin-stamp.mjs marker [phase]`; a phase means pipeline code).
 */
import { fileURLToPath } from "node:url";

export const ORIGIN_RE = /<!--\s*FORGE:ORIGIN\s+(\{.*?\})\s*-->/s;
export const ORIGIN_BY = Object.freeze(["human", "session", "pipeline"]);
const SESSION_KEYS = ["CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID", "CLAUDECODE", "CODEX_THREAD_ID", "OPENCODE_SESSION_ID"];
const num = (v) => { const n = Number(String(v ?? "").replace(/^#/, "")); return Number.isSafeInteger(n) && n > 0 ? n : null; };

/** {v,by,phase,parent,run}. opts: {phase, parent, run, by (forced)}, env defaults FORGE_PHASE / FORGE_ISSUE / FORGE_RUN. */
export function originRecord(opts = {}, env = process.env) {
  const phase = opts.phase ?? (env.FORGE_PHASE || null), run = opts.run ?? (env.FORGE_RUN || null);
  const by = opts.by ?? (run || phase ? "pipeline" : SESSION_KEYS.some((k) => env[k]) ? "session" : "human");
  return { v: 1, by, phase: phase || null, parent: num(opts.parent ?? (by === "pipeline" ? env.FORGE_ISSUE : null)), run: run || null };
}
export const originMarker = (opts, env) => `<!-- FORGE:ORIGIN ${JSON.stringify(originRecord(opts, env))} -->`;

/** body plus the marker (idempotent). `phase` is a string (pipeline code: by "pipeline") or an opts object. */
export function stampBody(body, phase = null, opts = {}, env = process.env) {
  const text = String(body ?? "");
  if (ORIGIN_RE.test(text)) return text;
  const o = typeof phase === "string" ? { by: "pipeline", phase, ...opts } : { ...(phase ?? {}), ...opts };
  return `${text}${text && !text.endsWith("\n") ? "\n" : ""}\n${originMarker(o, env)}\n`;
}

/** The parsed FORGE:ORIGIN record of an issue body, or null (absent, malformed or an unknown `by`). */
export function parseOrigin(body) {
  const m = ORIGIN_RE.exec(String(body ?? ""));
  if (!m) return null;
  try { const r = JSON.parse(m[1]); return r && ORIGIN_BY.includes(r.by) ? r : null; } catch { return null; }
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === "marker") process.stdout.write(`${originMarker(process.argv[3] ? { by: "pipeline", phase: process.argv[3] } : {})}\n`);
