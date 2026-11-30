// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * #6338: a compact per-lane digest, written beside the run log (`<runs>/<owner>__<repo>__<n>.digest.json`), so introspection
 * sees a lane even when its transcript stayed in a pool sandbox. Deterministic, no LLM; best effort, never throws.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { runLogKey } from "../engine/runlog.mjs";
import { writeAtomic } from "./batch.mjs";

const clip = (v, n) => String(v ?? "").replace(/\s+/g, " ").slice(0, n);
const STAGES = ["validate", "plan", "implement", "review", "pr", "merge", "close"];

export const runsDir = (env = process.env) => env.FORGE_RUNS_DIR || join(homedir(), ".forge", "runs");
export const digestPath = (dir, issue, repo = null) => join(dir, `${runLogKey(issue, repo)}.digest.json`);

/** The digest object from the lane telemetry `T` and the terminal facts. */
export function buildDigest({ issue, repo = null, reason, code = null, detail = "", T = {}, usage = {}, files = [], wallMs = null, placement = null } = {}) {
  const stages = {};
  for (const s of STAGES) if (T[s] != null) stages[s] = clip(Array.isArray(T[s]) ? T[s].join(" ") : typeof T[s] === "object" ? JSON.stringify(T[s]) : T[s], 160);
  return {
    v: 1, issue, repo, reason, code, detail: clip(detail, 300), placement,
    cost_usd: usage.cost_usd ?? null, input_tokens: usage.input ?? null, output_tokens: usage.output ?? null, wall_ms: wallMs,
    stages, base_sync: T.baseSync ?? null, decisions: (T.decisions ?? []).slice(0, 10).map((d) => clip(d, 160)),
    anomalies: (T.anomalies ?? []).slice(0, 10).map((d) => clip(d, 160)), files: files.slice(0, 50),
  };
}

/** Write the digest; returns its path, or null when it could not be written. */
export function writeDigest(opts, { dir = runsDir(), write = writeAtomic } = {}) {
  try {
    const p = digestPath(dir, opts.issue, opts.repo ?? null);
    write(p, JSON.stringify(buildDigest(opts)) + "\n");
    return p;
  } catch { return null; }
}
