// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #4769: default-off rollouts must not ship dormant. Pure helpers: detect new off-by-default keys in a diff of a repo-declared
// rollout registry, require an activation row for them, check mode-naming acceptance criteria, and report dormant flags.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseForgeYaml } from "../forge-utils.mjs";

export const DEFAULT_DORMANT_DAYS = 14;
const OFF = String.raw`(?:false|False|FALSE|0|off|OFF|null|None|""|''|"(?:false|off|0)"|'(?:false|off|0)')`;
const ENTRY_RE = new RegExp(String.raw`^["']?([A-Za-z_][\w.-]*)["']?\s*[:=]\s*${OFF}\s*,?;?\s*(?:#.*|//.*)?$`);
const MODE_RE = /\b(shadow|cohort|treated)\b/i;
const flagRe = (flag) => new RegExp(`(^|[^\\w])${String(flag).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\w])`);

/** forge.yaml `rollouts: files: "a.json,b.py"` (comma-separated paths of the registry or env flag list) and `dormant_days`; null when absent. */
export function readRollouts(cwd, read = (p) => readFileSync(p, "utf8")) {
  let sec;
  try { sec = parseForgeYaml(read(join(cwd, "forge.yaml")))?.rollouts; } catch { return null; }
  const files = String(sec?.files ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (!files.length) return null;
  const days = Number(sec?.dormant_days);
  const cfg = { files, days: Number.isFinite(days) && days > 0 ? days : DEFAULT_DORMANT_DAYS };
  // Optional keys (#6652), added only when declared so an absent key leaves the shape and behaviour unchanged.
  const target = Number(sec?.target_exposure), starved = Number(sec?.starved_days), promote = String(sec?.promote_file ?? "").trim();
  if (sec?.target_exposure !== undefined && Number.isFinite(target) && target >= 0) cfg.target = target;
  if (sec?.starved_days !== undefined && Number.isFinite(starved) && starved > 0) cfg.starvedDays = starved;
  const targets = {};
  for (const kv of String(sec?.targets ?? "").split(",")) {
    const m = /^\s*([A-Za-z_][\w.*-]*)\s*=\s*(\d+(?:\.\d+)?)\s*%?\s*$/.exec(kv);
    if (m) targets[m[1]] = Number(m[2]);
  }
  if (Object.keys(targets).length) cfg.targets = targets;
  if (promote) cfg.promoteFile = promote;
  return cfg;
}

const inRegistry = (cfg, path) => (cfg?.files ?? []).some((f) => path === f || path.startsWith(f.endsWith("/") ? f : `${f}/`));

/** The keys a unified diff adds to a registry file with a default of off/false/0 (a key that is only changed, not new, is excluded). */
export function detectNewOffKeys(cfg, diffText) {
  if (!cfg?.files?.length) return [];
  const added = new Set(), seen = new Set();
  let path = null;
  for (const line of String(diffText ?? "").split("\n")) {
    const m = /^\+\+\+ (?:b\/)?(.+)$/.exec(line);
    if (m) { path = m[1].trim(); continue; }
    if (!path || !inRegistry(cfg, path) || !/^[+-][^+-]|^[+-]$/.test(line)) continue;
    const e = ENTRY_RE.exec(line.slice(1).trim());
    if (line[0] === "-") { const k = /^["']?([A-Za-z_][\w.-]*)["']?\s*[:=]/.exec(line.slice(1).trim()); if (k) seen.add(k[1]); }
    else if (e) added.add(e[1]);
  }
  return [...added].filter((k) => !seen.has(k)).sort();
}

const matches = (pattern, flag) => (pattern.endsWith("*") ? flag.startsWith(pattern.slice(0, -1)) : pattern === flag);
/** Whether a requirement is an activation row for `flag`: a defer `owner:promote:<flag>` bucket, or a deliver row whose why/evidence names it. */
export function coversFlag(r, flag) {
  const b = String(r?.bucket ?? "");
  if (r?.disposition === "defer" && b.startsWith("owner:promote:")) return matches(b.slice("owner:promote:".length), flag);
  return r?.disposition === "deliver" && flagRe(flag).test(`${r?.why ?? ""} ${r?.evidence ?? ""}`);
}
const uncovered = (contract, keys) => keys.filter((k) => !(contract?.requirements ?? []).some((r) => coversFlag(r, k)));

/** Conformance failures: every new off key needs an activation row; a requirement naming shadow/cohort/treated fails while its flag ships off uncovered. */
export function activationFailures(contract, keys) {
  const miss = uncovered(contract, keys ?? []);
  if (!miss.length) return [];
  const out = [{ kind: "activation_missing", detail: `default-off ${miss.join(", ")} added with no activation row: add a requirement with bucket owner:promote:<flag> (first cohort, guard metrics, shadow evidence) or a deliver row naming the flag` }];
  for (const r of contract?.requirements ?? []) {
    if (MODE_RE.test(String(r?.quote ?? "")) && r.disposition === "deliver") out.push({ kind: "mode_unreachable", detail: `${r.id} names ${MODE_RE.exec(r.quote)[1].toLowerCase()} mode but ${miss.join(", ")} ships off and no activation row covers it` });
  }
  return out;
}

const ON_RE = /^(?:on|true|1|enforce|enforced|live|treated|active)$/i, OFF_RE = /^(?:off|false|0|null|none|disabled|)$/i;
const pct = (v) => (Number.isFinite(Number(v)) && v !== null && v !== "" && Number(v) >= 0 && Number(v) <= 100 ? Number(v) : null);
/**
 * #6652: a flag state as `{mode: off|shadow|percent|on|unknown, percent, since, exposure, lastSeen}`. An adapter may still return a
 * string ("off", "on", "shadow", "5", "5%"); an object keeps its fields. Anything unrecognised is mode "unknown" (fail closed).
 */
export function normalizeFlagState(raw) {
  const o = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : { mode: raw };
  const m = String(o.mode ?? "").trim(), pm = /^(\d+(?:\.\d+)?)\s*%?$/.exec(m);
  let mode = "unknown", percent = pct(o.percent);
  if (OFF_RE.test(m)) mode = "off";
  else if (ON_RE.test(m)) mode = "on";
  else if (/^shadow$/i.test(m)) mode = "shadow";
  else if (/^percent$/i.test(m) && percent !== null) mode = "percent";
  else if (pm && pct(pm[1]) !== null) { mode = "percent"; percent = pct(pm[1]); }
  if (mode === "off") percent = 0;
  if (mode === "on") percent = 100;
  const ex = pct(o.exposure);
  const exposure = mode === "unknown" ? null : ex ?? (mode === "shadow" ? 0 : percent);
  return { mode, percent: mode === "unknown" ? null : percent, since: o.since ?? null, exposure, lastSeen: o.lastSeen ?? null };
}

const targetFor = (cfg, flag) => {
  for (const [k, v] of Object.entries(cfg?.targets ?? {})) if (matches(k, flag)) return v;
  return cfg?.target ?? null;
};

/**
 * Dormancy report: introduced `[{flag, parent, since}]` (since: ms or ISO) that `flagState(flag)` (injected, read-only; a string or the
 * structured state, see normalizeFlagState) shows dormant after `days`: still "off", exposure below the declared target
 * (`cfg.targets` per flag, else `cfg.target`), starved (no `lastSeen` within `cfg.starvedDays`), or "unknown" (fails closed, reported).
 * Minus flags with a recorded keep-off decision (`decisions`: `[{flag, decision:"keep-off"}]`, flag may end in `*`).
 * Entries are `{flag, parent, days, reason}`, reason one of off|below_target|starved|unknown.
 */
export async function dormancyReport({ introduced = [], flagState, decisions = [], now = Date.now(), days = DEFAULT_DORMANT_DAYS, cfg = null }) {
  const kept = decisions.filter((d) => d?.decision === "keep-off").map((d) => String(d.flag));
  const out = [];
  for (const i of introduced) {
    const age = Math.floor((now - new Date(i.since).getTime()) / 86400e3);
    if (!(age >= days) || kept.some((k) => matches(k, i.flag))) continue;
    const st = normalizeFlagState(await flagState(i.flag)), target = targetFor(cfg, i.flag);
    const seen = st.lastSeen == null ? NaN : new Date(st.lastSeen).getTime();
    let reason = null;
    if (st.mode === "unknown") reason = "unknown";
    else if (st.mode === "off") reason = "off";
    else if (cfg?.starvedDays && st.lastSeen != null && !(now - seen < cfg.starvedDays * 86400e3)) reason = "starved";
    else if (target !== null && st.exposure < target) reason = "below_target";
    if (reason) out.push({ flag: i.flag, parent: i.parent ?? null, days: age, reason });
  }
  return out.sort((a, b) => b.days - a.days);
}

/**
 * #6652, optional (needs `cfg.promoteFile`; absent -> nothing happens): apply a RECORDED owner decision `{flag, decision:"promote", by, at}`
 * by running the command the repo-declared promote file (read like .forge/post-deploy-checks.json: `{ "<flag or PREFIX*>": {"run": "cmd"} }`,
 * a bare string is `run`) lists for that flag. Never a timeout or an unlisted command. `read(path)` and `run(cmd)` are injected; returns an
 * audit record `{applied, flag, reason?, cmd?, by?, at?, exit?}`.
 */
export async function applyPromotion({ cfg, flag, decisions = [], read, run, now = Date.now() }) {
  if (!cfg?.promoteFile) return { applied: false, flag, reason: "disabled" };
  const d = decisions.find((x) => x?.decision === "promote" && x.by && matches(String(x.flag), flag));
  if (!d) return { applied: false, flag, reason: "no_owner_decision" };
  let table;
  try { table = JSON.parse(String(read(cfg.promoteFile))); } catch { return { applied: false, flag, reason: "promote_file_unreadable" }; }
  const hit = table && typeof table === "object" ? Object.entries(table).find(([k]) => matches(k, flag)) : null;
  const cmd = typeof hit?.[1] === "string" ? hit[1] : hit?.[1]?.run;
  if (typeof cmd !== "string" || !cmd.trim()) return { applied: false, flag, reason: "not_allow_listed" };
  const exit = Number(await run(cmd)) || 0;
  return { applied: exit === 0, flag, cmd, by: d.by, at: new Date(now).toISOString(), exit, ...(exit ? { reason: "command_failed" } : {}) };
}

const LIVE_MODES = /^(?:on|true|1|enforce|enforced|live|treated|active)$/i;
const MODE_LINE_RE = /^["']?([A-Za-z_][\w.-]*)["']?\s*[:=]\s*["']?([A-Za-z0-9_]+)["']?\s*,?;?\s*(?:#.*|\/\/.*)?$/;
/**
 * #5240: the current mode of every rollout flag (declared in the forge.yaml `rollouts` registry files) that a changed file
 * names, `[{flag, mode, live}]`; `live` is false for shadow/off/cohort-less modes, i.e. the change is inert in production.
 * `read(path)` returns file text or throws; unreadable files and an absent registry give [].
 */
export function rolloutModes(cfg, changedFiles, read) {
  if (!cfg?.files?.length) return [];
  const modes = new Map();
  for (const f of cfg.files) {
    let text; try { text = String(read(f)); } catch { continue; }
    for (const l of text.split("\n")) { const m = MODE_LINE_RE.exec(l.trim()); if (m) modes.set(m[1], m[2]); }
  }
  if (!modes.size) return [];
  const texts = [];
  for (const f of changedFiles ?? []) { if (inRegistry(cfg, f)) continue; try { texts.push(String(read(f))); } catch { /* deleted or unreadable */ } }
  return [...modes].filter(([flag]) => texts.some((t) => flagRe(flag).test(t))).map(([flag, mode]) => ({ flag, mode, live: LIVE_MODES.test(mode) })).sort((a, b) => a.flag.localeCompare(b.flag));
}

const LIVE_ACCEPTANCE_RE = /\b(?:live|production|prod|post-deploy|real[- ]browser|measur\w*)\b/i;
/**
 * #5285: a requirement deferred for live or post-deploy verification while a live (default-on) rollout is touched ships
 * unverified in production. `modes` is rolloutModes' output; returns `[{id, flag}]` of the deferred rows that block close.
 */
export function liveDeferralBlocks(contract, modes) {
  const live = (modes ?? []).filter((m) => m.live).map((m) => m.flag);
  if (!live.length) return [];
  const out = [];
  for (const r of contract?.requirements ?? []) {
    if (r?.disposition !== "defer" && r?.disposition !== "post-deploy") continue;
    if (r.transferred || /\[type:(?:e2e|manual)\]/i.test(String(r.quote ?? ""))) { out.push({ id: r.id, flag: live.join(", ") }); continue; } // #5339: transferred to the epic, still unrun
    const b = String(r.bucket ?? "");
    if (r.disposition === "post-deploy" || b === "post-deploy" || b === "verify-now" || b === "host" || LIVE_ACCEPTANCE_RE.test(`${r.quote ?? ""} ${r.why ?? ""}`)) out.push({ id: r.id, flag: live.join(", ") });
  }
  return out;
}
