// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #6269: validate tool probe. No fixed lane image predicts every repo's tools, so before builder spend each validate and
 * precheck command's real executable is resolved IN the lane's own image or sandbox (`command -v`, and `python -m <mod>`
 * importability) and a command that cannot run there is never frozen:
 *   1. unwrap `cd X &&`, `env`, `nice`, `timeout`, `poetry run`, `uv run`, `npx`, `pnpm exec`, `bash -c` ... to the executable;
 *   2. missing tool with an installer (lane_tools recipe, image manifest, pip for a module): provisioned in the sandbox, re-probed;
 *   3. missing tool with no installer: one deterministic rewrite to an available equivalent (`python` -> `python3`,
 *      `pip` -> `python3 -m pip`), else the check is marked out of band with a reason;
 *   4. one VALIDATE_TOOL_PROBE event with per-command results (the scorecard counts tool gaps per repo and image).
 * Codebase-agnostic: nothing here names a repo; Python, Node, Go and Rust commands resolve the same way. Pure apart from the
 * injected `probe(command) -> rc` and `install(commands) -> {ok}` seams; no LLM.
 */
import { shellSegments } from "./preflight.mjs";
import { recipeFor, installCommands, genericInstallCommands } from "../pool/lane-tools.mjs";
import { loadImageManifest, manifestProvides } from "../pool/image-manifest.mjs";

export const TOOL_PROBE_EVENT = "VALIDATE_TOOL_PROBE";
export const TOOL_PROBE_CAP = 40;

const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const esc = (x) => String(x).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const PY_PROBE = "import importlib.util,sys;sys.exit(0 if importlib.util.find_spec(sys.argv[1]) else 3)";
const PY_RE = /^python(\d+(\.\d+)?)?$/;
/** Shell builtins and keywords: always present, never probed. */
const BUILTINS = new Set(["cd", "echo", "true", "false", "test", "[", "[[", "export", "set", "unset", "exit", "source", ".", ":", "printf", "read", "wait", "return", "if", "then", "else", "fi", "for", "do", "done", "while", "until", "case", "esac", "time", "exec", "command", "builtin", "type", "ulimit", "trap", "local", "declare", "eval", "shift", "pwd", "umask", "alias"]);
/** Wrappers that pass the rest of the command through (probed themselves, the inner command is resolved too). */
const PASS = {
  env: { flags: { "-u": 1, "-C": 1, "-S": 1, "--unset": 1, "--chdir": 1 }, assigns: true },
  nice: { flags: { "-n": 1, "--adjustment": 1 } },
  nohup: { flags: {} },
  sudo: { flags: { "-u": 1, "-g": 1, "-C": 1, "-D": 1, "-h": 1, "-p": 1, "-r": 1, "-t": 1, "-U": 1 } },
  ionice: { flags: { "-c": 1, "-n": 1, "-p": 1, "-t": 0 } },
  "xvfb-run": { flags: { "-a": 0, "-n": 1, "-s": 1, "-e": 1, "-f": 1, "-l": 0 } },
  timeout: { flags: { "-s": 1, "-k": 1, "--signal": 1, "--kill-after": 1 }, duration: true },
};
/** Runners that execute the program inside their own environment (venv, node_modules/.bin): only the runner is probed. */
const RUNNERS = {
  poetry: { sub: ["run"], flags: { "-C": 1, "--directory": 1, "-P": 1, "--project": 1 } },
  uv: { sub: ["run"], flags: { "--with": 1, "-p": 1, "--python": 1, "--project": 1, "--directory": 1, "--extra": 1, "--group": 1, "--with-requirements": 1, "--env-file": 1, "--package": 1, "--only-group": 1 } },
  pipenv: { sub: ["run"], flags: {} },
  pdm: { sub: ["run"], flags: { "-p": 1, "--project": 1 } },
  hatch: { sub: ["run"], flags: { "-e": 1, "--env": 1 } },
  rye: { sub: ["run"], flags: {} },
  conda: { sub: ["run"], flags: { "-n": 1, "--name": 1, "-p": 1, "--prefix": 1 } },
  pnpm: { sub: ["exec", "dlx"], flags: { "-C": 1, "--dir": 1, "--filter": 1, "-F": 1, "-r": 0, "--recursive": 0 } },
  yarn: { sub: ["exec", "run", "dlx"], flags: { "--cwd": 1 } },
  npm: { sub: ["exec", "x"], flags: { "--prefix": 1, "-C": 1, "-w": 1, "--workspace": 1 } },
  bun: { sub: ["x"], flags: {} },
};
const DIRECT_RUNNERS = { npx: { flags: { "-p": 1, "--package": 1, "-c": 1, "--call": 1, "--node-options": 1 } }, bunx: { flags: {} } };

/** A word that never names a probe-able executable: a path, `$VAR`, a flag, a builtin or an assignment. */
const unprobeable = (w) => !w || w.includes("/") || w.startsWith("$") || w.startsWith("-") || w.startsWith(".") || /^[A-Za-z_]\w*=/.test(w) || BUILTINS.has(w) || /[`*?{}<>]/.test(w);

/** Skips a wrapper's own flags (a flag in `flags` takes `n` values; `--x=y` takes none) from `i`; returns the next index. */
function skipFlags(words, i, flags, { assigns = false, duration = false } = {}) {
  while (i < words.length) {
    const w = words[i];
    if (w === "--") { i++; break; }
    if (/^-\d+$/.test(w)) { i++; continue; } // nice -5
    if (w.startsWith("-") && w.length > 1) { i += 1 + (!w.includes("=") ? flags[w] ?? 0 : 0); continue; }
    if (assigns && /^[A-Za-z_]\w*=/.test(w)) { i++; continue; }
    break;
  }
  if (duration && i < words.length && /^\d+(\.\d+)?[smhd]?$/.test(words[i])) i++;
  return i;
}

/**
 * The tools one segment (a list of words) needs: [{kind: "command", tool, role: "wrapper"|"exe"}, {kind: "python-module", tool, interp}].
 * A program run by a venv/node runner (`poetry run pytest`, `npx vitest`) is resolved by the runner: only the runner is needed.
 */
export function segmentNeeds(words, depth = 0) {
  const out = [];
  let i = 0;
  while (i < words.length && (/^[A-Za-z_]\w*=/.test(words[i]) || words[i] === "!" || words[i] === "time" || words[i] === "exec" || words[i] === "command")) i++;
  for (let guard = 0; i < words.length && guard < 8; guard++) {
    const w = words[i];
    if (unprobeable(w)) return out;
    const pass = Object.hasOwn(PASS, w) ? PASS[w] : null;
    if (pass) {
      out.push({ kind: "command", tool: w, role: "wrapper" });
      i = skipFlags(words, i + 1, pass.flags, pass);
      continue;
    }
    if (Object.hasOwn(DIRECT_RUNNERS, w)) { out.push({ kind: "command", tool: w, role: "wrapper" }); return out; }
    if (Object.hasOwn(RUNNERS, w)) {
      out.push({ kind: "command", tool: w, role: "wrapper" });
      return out; // what a runner executes lives in its own environment, which a PATH probe cannot see
    }
    out.push({ kind: "command", tool: w, role: "exe" });
    const args = words.slice(i + 1);
    if (PY_RE.test(w)) {
      for (let j = 0; j < args.length; j++) {
        const a = args[j];
        if (a === "-m") { if (args[j + 1]) out.push({ kind: "python-module", tool: args[j + 1].split(".")[0], interp: w }); break; }
        if (a.startsWith("-m") && a.length > 2) { out.push({ kind: "python-module", tool: a.slice(2).split(".")[0], interp: w }); break; }
        if (a === "-c" || a.startsWith("-c")) break;
        if (["-W", "-X", "-Q"].includes(a)) { j++; continue; }
        if (!a.startsWith("-")) break;
      }
    } else if (["bash", "sh", "zsh", "dash"].includes(w) && depth < 1) {
      const c = args.indexOf("-c");
      if (c >= 0 && typeof args[c + 1] === "string") for (const seg of shellSegments(args[c + 1])) out.push(...segmentNeeds(seg, depth + 1));
    }
    return out;
  }
  return out;
}

/** Every tool a command needs, deduped, in order: `cd X && nice -n5 python -m pytest` -> nice, python, pytest(module of python). */
export function resolveTools(command) {
  const seen = new Set(), out = [];
  for (const seg of shellSegments(command)) {
    for (const n of segmentNeeds(seg)) {
      const k = `${n.kind}|${n.tool}|${n.interp ?? ""}`;
      if (!seen.has(k)) { seen.add(k); out.push(n); }
    }
  }
  return out;
}

/** One deterministic equivalent per missing name: `text` replaces the word, `check` is the probe that proves it runs. */
export const ALIASES = Object.freeze({
  python: { to: "python3", check: "command -v -- 'python3' >/dev/null 2>&1" },
  python3: { to: "python", check: "command -v -- 'python' >/dev/null 2>&1" },
  pip: { to: "python3 -m pip", check: "python3 -m pip --version >/dev/null 2>&1" },
  pip3: { to: "python3 -m pip", check: "python3 -m pip --version >/dev/null 2>&1" },
});

const ALIAS_FIRST = new Set(["python", "pip"]);
const PRE = String.raw`(^|[;&|(\n]\s*|\b(?:env|nice|timeout|time|exec|command|sudo|nohup|ionice)\b(?:\s+(?:--?[\w=.-]+|[A-Za-z_]\w*=\S*|\d+(?:\.\d+)?[smhd]?))*\s+|\b[A-Za-z_]\w*=\S*\s+)`;
/** Replaces `from` with `to` where `from` is the program word of a command (not an argument that spells the same). Pure. */
export function rewriteExe(command, from, to) {
  return String(command ?? "").replace(new RegExp(`${PRE}${esc(from)}(?=\\s|$|;|&|\\||\\))`, "g"), (_m, pre) => `${pre}${to}`);
}

const probeOf = (n, interp = n.interp) => (n.kind === "command" ? `command -v -- ${sq(n.tool)} >/dev/null 2>&1` : `${sq(interp)} -c ${sq(PY_PROBE)} ${sq(n.tool)} >/dev/null 2>&1`);

/** Install commands for a missing need: a lane_tools recipe, an apt/npm image-manifest entry, or pip for a Python module. [] when none. */
export function defaultInstallerFor(need, { manifest = loadImageManifest(), root = process.getuid?.() === 0 } = {}) {
  if (need.kind === "python-module") return genericInstallCommands({ kind: "python-module", tool: need.tool }, { root });
  const recipe = recipeFor(need.tool) ? installCommands(need.tool, { root }) : [];
  if (recipe.length) return recipe;
  if (manifestProvides(manifest, need.tool)) {
    const e = manifest.tools.find((t) => t.name === need.tool || t.binary === need.tool);
    const su = (c) => (root ? c : `sudo sh -c ${JSON.stringify(c)}`);
    if (e?.kind === "apt" && e.package) return [su(`apt-get update -qq && apt-get install -y --no-install-recommends ${e.package} && rm -rf /var/lib/apt/lists/*`)];
    if (e?.kind === "npm" && e.package) return [su(`npm install -g ${e.package}`)];
  }
  return [];
}

/**
 * Probes and resolves every tool of the contract's validate commands (and repro_test).
 *   probe(command) -> rc            runs a read-only probe where the lane runs (rc 0 = present, 124 = no evidence = present)
 *   install(commands) -> {ok}       provisions in that sandbox; null = this placement may not install (a host)
 *   repoHas(name) / owned(name)     names the repo tracks or a dependency install provides: never probed
 *   replaceable                     the placement can be swapped for a host that has the tool: a tool with no installer or
 *                                   equivalent stays `unresolved` for that re-placement instead of going out of band
 * Returns {contract, results, summary, provision, rewrites, outOfBand}; `contract` has rewrites applied and out-of-band
 * validates removed (kept when the removal would leave no validate, or for repro_test: those stay `unresolved`).
 */
export async function probeValidateTools({ contract, probe, install = null, installerFor = defaultInstallerFor, repoHas = () => false, owned = () => false, replaceable = false, cap = TOOL_PROBE_CAP } = {}) {
  const cmds = [...(Array.isArray(contract?.validate) ? contract.validate : []).filter((v) => v?.id && typeof v.command === "string"),
    ...(contract?.repro_test && typeof contract.repro_test.command === "string" && contract.repro_test.command.trim() ? [{ id: "repro_test", command: contract.repro_test.command }] : [])];
  const ok = async (command) => { try { const r = await probe(command); const rc = typeof r === "number" ? r : r?.rc; return rc === 0 || rc === 124; } catch { return false; } };
  const skip = (n) => repoHas(n.tool) || owned(n.tool);

  const needs = new Map(); // key -> {need, ids}
  for (const v of cmds) for (const n of resolveTools(v.command)) {
    if (skip(n)) continue;
    const k = `${n.kind}|${n.tool}|${n.interp ?? ""}`;
    if (!needs.has(k)) needs.set(k, { need: n, ids: new Set() });
    needs.get(k).ids.add(v.id);
  }
  const all = [...needs.values()], list = all.slice(0, cap), dropped = all.length - list.length;
  const state = new Map(); // tool key -> {present, action, to, installed}
  const rewrites = new Map(); // from -> to (applied to commands that use it)
  const provision = [];

  // commands first: module probes depend on the interpreter they will run under
  for (const { need } of list.filter((x) => x.need.kind === "command")) {
    const k = `command|${need.tool}|`;
    if (await ok(probeOf(need))) { state.set(k, { present: true, action: "none" }); continue; }
    const alias = ALIASES[need.tool], viaAlias = async () => { if (!alias || !await ok(alias.check)) return false; rewrites.set(need.tool, alias.to); state.set(k, { present: false, action: "rewritten", to: alias.to }); return true; };
    // `python` and `pip` are names no installer provides (the recipes install python3 and pip3): the equivalent comes first, no install
    if (ALIAS_FIRST.has(need.tool) && await viaAlias()) continue;
    const cmdsToRun = install ? installerFor(need) : [];
    if (cmdsToRun.length) {
      const ins = await install(cmdsToRun).catch(() => ({ ok: false }));
      provision.push({ tool: need.tool, kind: need.kind, ok: ins?.ok !== false });
      if (ins?.ok !== false && await ok(probeOf(need))) { state.set(k, { present: false, action: "provisioned" }); continue; }
    }
    if (await viaAlias()) continue;
    const installable = !install && installerFor(need).length > 0;
    if (installable || replaceable) { state.set(k, { present: false, action: "unresolved", reason: `${need.tool} is missing here and ${installable ? "this placement may not install it" : "has no installer or equivalent; the lane is re-placed on a host that has it"}` }); continue; }
    state.set(k, { present: false, action: "out_of_band", reason: `${need.tool} is not in the lane image and has no installer or equivalent` });
  }
  for (const { need } of list.filter((x) => x.need.kind === "python-module")) {
    const k = `python-module|${need.tool}|${need.interp}`;
    const interp = rewrites.get(need.interp) ?? need.interp;
    const ik = state.get(`command|${need.interp}|`);
    if (ik?.action === "out_of_band" || ik?.action === "unresolved") { state.set(k, { present: false, action: ik.action, reason: ik.reason }); continue; }
    if (await ok(probeOf(need, interp))) { state.set(k, { present: true, action: "none" }); continue; }
    const cmdsToRun = install ? installerFor(need) : [];
    if (cmdsToRun.length) {
      const ins = await install(cmdsToRun).catch(() => ({ ok: false }));
      provision.push({ tool: need.tool, kind: need.kind, ok: ins?.ok !== false });
      if (ins?.ok !== false && await ok(probeOf(need, interp))) { state.set(k, { present: false, action: "provisioned" }); continue; }
    }
    state.set(k, { present: false, action: install || !installerFor(need).length ? "out_of_band" : "unresolved", reason: `python module ${need.tool} is not importable under ${interp} and could not be installed` });
  }

  const results = [], outIds = new Set(), unresolvedIds = new Set();
  const next = { ...contract };
  const rewriteCmd = (c) => { let s = c; for (const [from, to] of rewrites) s = rewriteExe(s, from, to); return s; };
  for (const v of cmds) {
    const tools = resolveTools(v.command).filter((n) => !skip(n)).map((n) => {
      const s = state.get(`${n.kind}|${n.tool}|${n.interp ?? ""}`);
      return s ? { tool: n.tool, kind: n.kind, status: s.present ? "present" : "missing", action: s.action, ...(s.to ? { to: s.to } : {}), ...(s.reason ? { reason: s.reason } : {}) } : { tool: n.tool, kind: n.kind, status: "not_probed", action: "none" };
    });
    const bad = tools.find((t) => t.action === "out_of_band" || t.action === "unresolved");
    const rew = rewriteCmd(v.command);
    const status = bad ? bad.action : rew !== v.command ? "rewritten" : tools.some((t) => t.action === "provisioned") ? "provisioned" : "ok";
    if (bad?.action === "out_of_band") outIds.add(v.id); else if (bad) unresolvedIds.add(v.id);
    results.push({ id: v.id, command: v.command, status, tools, ...(status === "rewritten" ? { rewritten: rew } : {}), ...(bad ? { reason: bad.reason } : {}) });
  }
  const rewrittenById = new Map(results.filter((r) => r.rewritten).map((r) => [r.id, r.rewritten]));
  if (Array.isArray(contract?.validate)) {
    const keep = contract.validate.filter((v) => !outIds.has(v.id));
    const drop = keep.length > 0 ? outIds : new Set(); // never empty the validate list: the rest is the existing correction's
    for (const id of outIds) if (!drop.has(id)) { unresolvedIds.add(id); outIds.delete(id); const r = results.find((x) => x.id === id); if (r) r.status = "unresolved"; }
    next.validate = contract.validate.filter((v) => !outIds.has(v.id)).map((v) => (rewrittenById.has(v.id) ? { ...v, command: rewrittenById.get(v.id) } : v));
    const oob = contract.validate.filter((v) => outIds.has(v.id)).map((v) => ({ id: v.id, command: v.command, reason: results.find((r) => r.id === v.id)?.reason }));
    if (oob.length) next.out_of_band_validate = [...(Array.isArray(contract.out_of_band_validate) ? contract.out_of_band_validate : []), ...oob];
  }
  if (contract?.repro_test && rewrittenById.has("repro_test")) next.repro_test = { ...contract.repro_test, command: rewrittenById.get("repro_test") };

  const count = (s) => results.filter((r) => r.status === s).length;
  const summary = { commands: results.length, tools_probed: list.length, tools_not_probed: dropped, missing: [...state.values()].filter((s) => !s.present).length, ok: count("ok"), provisioned: count("provisioned"), rewritten: count("rewritten"), out_of_band: count("out_of_band"), unresolved: count("unresolved") };
  return { contract: next, results, summary, provision, rewrites: [...rewrites].map(([from, to]) => ({ from, to })), outOfBand: [...outIds].sort(), unresolved: [...unresolvedIds].sort(), changed: next !== contract && (rewrittenById.size > 0 || outIds.size > 0) };
}

/** The typed telemetry event (one per freeze): per-command results so the scorecard counts tool gaps per repo and image. */
export const toolProbeEvent = (r, { image = null, ms = 0 } = {}) => ({
  event: TOOL_PROBE_EVENT, ...r.summary, image, ms,
  results: r.results.map((x) => ({ id: x.id, status: x.status, tools: x.tools.filter((t) => t.status !== "present").map((t) => ({ tool: t.tool, kind: t.kind, action: t.action, ...(t.to ? { to: t.to } : {}) })), ...(x.rewritten ? { from: x.command, to: x.rewritten } : {}), ...(x.reason ? { reason: x.reason } : {}) })),
});
