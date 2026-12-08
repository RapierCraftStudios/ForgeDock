// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #6558: the tests that import a changed file (transitively), as capped runner commands for the pre-PR check round.
 * A lane merges without CI (#6150), so a test that imports a changed module otherwise first runs on staging. The graph
 * is testengine's (generic across JS/TS and Python); this module ranks the selection by import distance, drops tests a
 * declared command already names, caps it, and renders one runner command per ecosystem and chunk. The commands ride
 * the existing round (budget, per-command timeout, deferral, builder fix round). Fail open: any error means no commands.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildGraph, selectTests, repoInputs, readTestsConfig, ecosystemOf } from "./testengine.mjs";
import { parseForgeYaml } from "../forge-utils.mjs";

export const AFFECTED_MAX_DEFAULT = 40;
export const AFFECTED_CHUNK = 20;

const SAFE = /^[\w@%+=:,./-]+$/;
const quote = (p) => (SAFE.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`);

/** forge.yaml `lean.precheck.affected_max` (flattened to `precheck_affected_max` or `affected_max`); the default when absent or invalid. */
export function readAffectedMax(cwd = process.cwd()) {
  try {
    const l = parseForgeYaml(readFileSync(join(cwd, "forge.yaml"), "utf8"))?.lean ?? {};
    const n = Number(String(l.precheck_affected_max ?? l.affected_max ?? "").trim());
    return Number.isInteger(n) && n >= 0 && n <= 500 ? n : AFFECTED_MAX_DEFAULT;
  } catch { return AFFECTED_MAX_DEFAULT; }
}

/** The JS runner the repo's own `scripts.test` uses, or null when it names none of the known ones. */
export function jsRunner(read) {
  let script = "";
  try { script = String(JSON.parse(read("package.json") ?? "{}")?.scripts?.test ?? ""); } catch { return null; }
  if (/\bvitest\b/.test(script)) return "npx vitest run";
  if (/\bjest\b/.test(script)) return "npx jest";
  if (/node\s+(?:--\S+\s+)*--test\b/.test(script)) return "node --test${FORGE_HOST_PARALLELISM:+ --test-concurrency=$FORGE_HOST_PARALLELISM}";
  return null;
}

/** #6693: the collection-only form of a simple pytest/jest/vitest command (the runnability probe), or null when the runner has none (node --test) or the command is compound. */
export function collectProbe(command) {
  const c = String(command ?? "").trim();
  if (/[&;|`$()<>]/.test(c.replace(/\$\{FORGE_HOST_PARALLELISM:\+[^}]*\}/g, ""))) return null;
  if (/^(?:python3? -m pytest|pytest)\b/.test(c)) return `${c} --collect-only -q`;
  if (/^npx jest\b/.test(c)) return `${c} --listTests`;
  if (/^npx vitest run\b/.test(c)) return c.replace(/^npx vitest run/, "npx vitest list");
  return null;
}

/** Import distance (edges) from any changed file to each file that reaches it (breadth-first over reverse imports), and each file's direct import count. */
export function distances({ files, changed, read }) {
  const { deps } = buildGraph({ files, read });
  const fanout = new Map([...deps].map(([f, tos]) => [f, tos.size]));
  const rdeps = new Map();
  for (const [from, tos] of deps) for (const to of tos) (rdeps.get(to) ?? rdeps.set(to, []).get(to)).push(from);
  const dist = new Map(changed.map((c) => [c, 0])), queue = [...changed];
  for (let i = 0; i < queue.length; i++) for (const up of rdeps.get(queue[i]) ?? []) if (!dist.has(up)) { dist.set(up, dist.get(queue[i]) + 1); queue.push(up); }
  return { dist, fanout };
}

/**
 * @param {{files: string[], changed: string[], read: Function, cfg: object, covered?: string[], max?: number, chunk?: number}} p
 *   `covered`: commands already planned; a test file they name is not repeated.
 * @returns {{commands: string[], tests: string[], total: number, mode: string, dropped: number, why: string}}
 */
export function planAffected({ files, changed, read, cfg, covered = [], max = AFFECTED_MAX_DEFAULT, chunk = AFFECTED_CHUNK }) {
  const none = (why, mode = "none", total = 0) => ({ commands: [], tests: [], total, mode, dropped: 0, why });
  const lane = (changed ?? []).filter(Boolean);
  if (!lane.length || !(max > 0)) return none(max > 0 ? "no changed files" : "disabled");
  const sel = selectTests({ files, changed: lane, read, cfg });
  if (sel.mode === "all") return none("selection is run-everything; left to CI", "all", sel.total);
  const named = covered.join("\n");
  const { dist, fanout } = distances({ files, changed: lane.map((c) => c.replace(/^\.\//, "")), read });
  const rank = (t) => dist.get(t) ?? Infinity;
  // nearest importer first; among equals the narrower test (fewer imports) first: it is the cheaper and more targeted probe
  const fresh = sel.tests.filter((t) => !named.includes(t)).sort((a, b) => rank(a) - rank(b) || (fanout.get(a) ?? 0) - (fanout.get(b) ?? 0) || (a < b ? -1 : 1));
  const tests = fresh.slice(0, max);
  const commands = [];
  const runners = { js: jsRunner(read), python: "python -m pytest -q" };
  for (const eco of ["js", "python"]) {
    const group = tests.filter((t) => ecosystemOf(t) === eco);
    if (!runners[eco]) continue;
    for (let i = 0; i < group.length; i += chunk) commands.push(`${runners[eco]} ${group.slice(i, i + chunk).map(quote).join(" ")}`);
  }
  return { commands, tests, total: sel.total, mode: sel.mode, dropped: Math.max(0, fresh.length - tests.length), why: commands.length ? "" : "no test imports the change" };
}

/** planAffected over a checkout's tracked files; `{commands: []}` on any error. */
export function affectedCommands({ cwd, changed, covered = [], max, inputs = repoInputs }) {
  try {
    const { files, read } = inputs(cwd);
    return planAffected({ files, changed, read, cfg: readTestsConfig(cwd), covered, max: max ?? readAffectedMax(cwd) });
  } catch (e) { return { commands: [], tests: [], total: 0, mode: "error", dropped: 0, why: String(e?.message ?? e) }; }
}
