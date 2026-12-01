// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #6280: launch surfaces beyond docs. forge.yaml `launch_surfaces: {mode, surfaces: {<name>: {paths, check}}}` declares each customer-facing
 * surface (sdk, pricing, ui, mcp, ...) with the globs that touch it and the repo's own checker. A lane whose diff touches a surface's `paths`
 * runs its `check` once with the touched files as arguments. Advisory only: a failing or unstartable check is reported, never blocking.
 * `mode: enforce` is read as advisory until the exit criterion (docs/CONFIG.md `launch_surfaces`) is met. Deterministic, 0 LLM calls.
 */
import { globToRegex } from "../../scripts/ci-local/lib.mjs";

const norm = (p) => String(p ?? "").trim().replace(/^\.\//, "");
const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const list = (v) => (Array.isArray(v) ? v : typeof v === "string" ? v.replace(/^\[|\]$/g, "").split(",") : []).map((x) => String(x ?? "").trim().replace(/^(["'])(.*)\1$/, "$2").trim()).filter(Boolean);

/** forge.yaml launch_surfaces: -> {mode: "advisory", surfaces: [{name, paths, check}]} or null when off. */
export function parseLaunchSurfaces(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const map = raw.surfaces;
  if (!map || typeof map !== "object" || Array.isArray(map)) return null;
  const surfaces = [];
  for (const [name, v] of Object.entries(map)) {
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    const paths = list(v.paths).map(norm), check = typeof v.check === "string" ? v.check.trim() : "";
    if (paths.length && check) surfaces.push({ name: String(name).trim(), paths, check });
  }
  return surfaces.length ? { mode: "advisory", surfaces } : null;
}

/**
 * Advisory results `[{surface, outcome: "pass"|"advisory", detail?}]` for the surfaces the diff touches. `run` is ({command}) => {rc, output}
 * (a `{r: {rc, output}}` wrapper is unwrapped). A check that cannot start (rc 127) is reported. Never throws, never blocks.
 */
export async function launchSurfaceNotes({ cfg, changedFiles, run }) {
  const out = [], changed = (changedFiles ?? []).map(norm);
  for (const s of cfg?.surfaces ?? []) {
    const res = s.paths.map((g) => globToRegex(g)), files = changed.filter((f) => res.some((re) => re.test(f)));
    if (!files.length) continue;
    let r;
    try { r = await run({ command: `${s.check} ${files.map(sq).join(" ")}` }); r = r?.r ?? r; } catch (e) { r = { rc: 127, output: String(e?.message ?? e) }; }
    if (r?.rc === 0) { out.push({ surface: s.name, outcome: "pass" }); continue; }
    const tail = String(r?.output ?? "").trim().split("\n").slice(-6).join("\n").slice(0, 600);
    out.push({ surface: s.name, outcome: "advisory", detail: `launch surface \`${s.name}\` (\`${s.check}\`) exited ${r?.rc ?? "?"} for ${files.slice(0, 3).join(", ")}${tail ? `: ${tail}` : ""}` });
  }
  return out;
}
