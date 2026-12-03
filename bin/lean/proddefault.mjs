// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: BUSL-1.1
// #6497: a change that reads a flag or backend whose production default disables it ships dead. Pure, deterministic (no model call):
// find disabled defaults in production compose/env/values files, intersect them with the variables the changed code reads, and
// turn each into a requirement the engine transfers to the epic (a post-deploy journey holds the epic open until it passes).

const OFF = String.raw`(?:disabled|off|false|0|none|no)`;
const SUBST_RE = new RegExp(String.raw`\$\{([A-Za-z_][A-Za-z0-9_]*):?-["']?${OFF}["']?\}`, "gi");
const ASSIGN_RE = new RegExp(String.raw`^\s*(?:-\s*)?["']?([A-Z][A-Z0-9_]*)["']?\s*[:=]\s*["']?(${OFF})["']?\s*(?:#.*)?$`, "i");
const CONFIG_RE = /(?:^|\/)(?:docker-compose|compose)[^/]*\.ya?ml$|(?:^|\/)\.env[^/]*$|(?:^|\/)values[^/]*\.ya?ml$/i;
const NON_PROD_RE = /(?:^|[/.\-_])(?:test|tests|dev|development|local|ci|example|sample|template|staging)(?:[/.\-_]|$)/i;
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** True for a compose, `.env` or Helm values file that is not named for a test/dev/local/example environment. */
export const isProdConfigPath = (p) => CONFIG_RE.test(p) && !NON_PROD_RE.test(p.replace(/^.*\//, "")) && !/(?:^|\/)(?:test|tests|examples?)\//i.test(p);

/** Disabled defaults of `files` [{path,text}] (production config files only): [{var, value, file, line}]. */
export function detectDisabledDefaults(files) {
  const out = [];
  for (const f of files ?? []) {
    if (!isProdConfigPath(f.path)) continue;
    String(f.text ?? "").split("\n").forEach((l, i) => {
      if (/^\s*#/.test(l)) return;
      for (const m of l.matchAll(SUBST_RE)) out.push({ var: m[1], value: /-["']?([^"'}]+)/.exec(m[0])[1], file: f.path, line: i + 1 });
      const a = ASSIGN_RE.exec(l);
      if (a) out.push({ var: a[1], value: a[2], file: f.path, line: i + 1 });
    });
  }
  return out;
}

/** The disabled defaults whose variable a changed non-config file names: [{var, value, file, line, readBy}], one per variable. */
export function dependenciesOf(changed, defaults) {
  const code = (changed ?? []).filter((f) => !CONFIG_RE.test(f.path));
  const seen = new Set(), out = [];
  for (const d of defaults ?? []) {
    if (seen.has(d.var)) continue;
    const re = new RegExp(`(^|[^A-Za-z0-9_])${escapeRe(d.var)}($|[^A-Za-z0-9_])`);
    const by = code.find((f) => re.test(String(f.text ?? "")));
    if (by) { seen.add(d.var); out.push({ ...d, readBy: by.path }); }
  }
  return out;
}

/** Requirements for transferToEpic: one per dependency; the epic's post-deploy journey is named `#<issue> PD-<VAR>`. */
export const disabledDepReqs = (deps) => (deps ?? []).map((d) => ({
  id: `PD-${d.var}`,
  quote: `${d.var} defaults to ${d.value} in ${d.file}:${d.line} and ${d.readBy} reads it: prove the feature works live in production (post-deploy journey plus a readiness/health entry)`,
}));

/** tracked: repo paths; changed: changed paths; read(path) -> text (throws when unreadable). Returns the dependencies [{var,...,readBy}]. */
export function scanProdDisabled({ tracked, changed, read }) {
  const safe = (p) => { try { return { path: p, text: String(read(p)) }; } catch { return null; } };
  const defaults = detectDisabledDefaults((tracked ?? []).filter(isProdConfigPath).map(safe).filter(Boolean));
  if (!defaults.length) return [];
  return dependenciesOf((changed ?? []).map(safe).filter(Boolean), defaults);
}
