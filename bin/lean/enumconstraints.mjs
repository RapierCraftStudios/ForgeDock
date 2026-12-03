// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #6496: CHECK / enum constraint facts and a literal gate. Builders invented `HandsTask(execution="cloud")` although the
 * migration's `CHECK (execution IN ('remote','local'))` and the protocol constants were in the repo. `extractConstraints`
 * reads SQL / alembic `CHECK (col IN (...))` and top-level `NAME = "value"` constants; `findLiteralViolations` flags a
 * string literal assigned to a constrained column in a model constructor or `.update(...)` call that is outside the allowed
 * set. Pure over texts; `repoConstraints` / `enumLiteralFindings` add git reads. No LLM. CLI: `--facts` | `--base <ref>`.
 */
import { execFileSync } from "node:child_process";

const FIXTURE = /(^|\/)(__fixtures__|fixtures?|testdata|__snapshots__)\//;
const CODE = /\.(py|ts|tsx|js|mjs|cjs)$/;
const TABLE_AT = /(?:CREATE TABLE(?: IF NOT EXISTS)?|ALTER TABLE(?: ONLY)?(?: IF EXISTS)?|create_table\(|create_check_constraint\([^,]*,)\s*["'`]?(\w+)/gi;
const CHECK_IN = /(?:CHECK|CheckConstraint)\s*\(\s*["'`]?"?(\w+)"?\s+IN\s*\(([^)]*)\)/gi;
const CONST = /^[ \t]*(?:export\s+const\s+)?([A-Z][A-Z0-9_]*)\s*(?::[^=\n]+)?=\s*(["'])([^"'\n]*)\2/gm;
const lineOf = (text, i) => text.slice(0, i).split("\n").length;
const strings = (s) => [...String(s).matchAll(/(["'])((?:(?!\1).)*)\1/g)].map((m) => m[2]);

/** `{tables:[{table,column,allowed,source}], constants:[{name,value,path}]}` from `[{path,text}]`; constants only when their value is in some allowed set. */
export function extractConstraints(files) {
  const tables = [], consts = [];
  for (const { path, text } of files) {
    const t = String(text ?? "");
    if (/\.(sql|py)$/.test(path)) {
      const at = [...t.matchAll(TABLE_AT)].map((m) => ({ i: m.index, name: m[1].toLowerCase() }));
      for (const m of t.matchAll(CHECK_IN)) {
        const prev = at.filter((a) => a.i < m.index).pop();
        const allowed = strings(m[2]);
        if (prev && allowed.length) tables.push({ table: prev.name, column: m[1].toLowerCase(), allowed, source: `${path}:${lineOf(t, m.index)}` });
      }
    }
    if (CODE.test(path)) for (const m of t.matchAll(CONST)) consts.push({ name: m[1], value: m[3], path: `${path}:${lineOf(t, m.index)}` });
  }
  const seen = new Set(), uniq = tables.filter((x) => { const k = `${x.table}.${x.column}=${x.allowed.join(",")}`; return !seen.has(k) && seen.add(k); });
  const vals = new Set(uniq.flatMap((x) => x.allowed));
  return { tables: uniq, constants: consts.filter((c) => vals.has(c.value)) };
}

const norm = (s) => String(s).toLowerCase().replace(/_/g, "").replace(/(ies)$/, "y").replace(/(es|s)$/, "");
const snake = (s) => s.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

/** `text` of a call's argument list starting after the `(` at `open`, nested calls and strings blanked; null when unbalanced. */
function topLevelArgs(text, open) {
  const stack = [];
  let out = "";
  const nested = () => stack.some((x) => x !== "T");
  for (let i = open + 1; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'") { const e = skipString(text, i); out += nested() ? " ".repeat(e - i + 1) : text.slice(i, e + 1); i = e; continue; }
    if (c === "{" && !nested()) { out += c; stack.push("T"); continue; }
    if ("([{".includes(c)) { stack.push(c); out += " "; continue; }
    if (")]}".includes(c)) {
      if (c === "}" && stack[stack.length - 1] === "T") { stack.pop(); out += c; continue; }
      if (!stack.length) return c === ")" ? { args: out, end: i } : null;
      stack.pop(); out += " "; continue;
    }
    out += nested() ? (c === "\n" ? "\n" : " ") : c;
  }
  return null;
}
/** Index of the closing quote of the string opened at `i`. */
function skipString(text, i) {
  for (let j = i + 1; j < text.length; j++) { if (text[j] === "\\") j++; else if (text[j] === text[i]) return j; }
  return text.length;
}

function calls(text) {
  const found = [];
  for (const m of text.matchAll(/(?:\b([A-Z]\w*)|\.(update|values))\s*\(/g)) {
    const r = topLevelArgs(text, m.index + m[0].length - 1);
    if (r) found.push({ model: m[1] ?? null, method: m[2] ?? null, args: r.args, argsAt: m.index + m[0].length });
  }
  return found;
}

/** Tables whose model class is constructed in `changed` (`[{path,text}]`), per the known constraints. */
export function tablesWritten(changed, constraints) {
  const out = new Set();
  for (const { path, text } of changed) {
    if (!CODE.test(path)) continue;
    for (const c of calls(String(text ?? ""))) for (const t of constraints.tables) if (c.model && norm(snake(c.model)) === norm(t.table)) out.add(t.table);
  }
  return [...out].sort();
}

/** Violations `{path,line,table,column,literal,allowed,suggest}`: a literal outside the allowed set in a constructor / update call. */
export function findLiteralViolations(changed, constraints) {
  const found = [];
  const colTables = {};
  for (const t of constraints.tables) (colTables[t.column] ??= new Set()).add(t.table);
  for (const { path, text } of changed) {
    if (!CODE.test(path) || FIXTURE.test(path)) continue;
    const t = String(text ?? "");
    for (const c of calls(t)) {
      for (const k of c.args.matchAll(/(?:^|[,(\s])(\w+)\s*(?:=(?!=)|:(?!:))\s*(["'])((?:(?!\2).)*)\2/g)) {
        const col = k[1].toLowerCase();
        const cands = constraints.tables.filter((x) => x.column === col && (c.model ? norm(snake(c.model)) === norm(x.table) : colTables[col].size === 1));
        for (const x of cands) {
          if (x.allowed.includes(k[3])) continue;
          const at = c.argsAt + c.args.indexOf(k[0]);
          found.push({ path, line: lineOf(t, at), table: x.table, column: col, literal: k[3], allowed: x.allowed,
            suggest: constraints.constants.filter((n) => x.allowed.includes(n.value)).map((n) => n.name), source: x.source });
        }
      }
    }
  }
  return found;
}

export const describeViolation = (v) => `${v.path}:${v.line}: ${v.table}.${v.column} = "${v.literal}" is outside CHECK (${v.allowed.join(", ")}) at ${v.source}${v.suggest.length ? `; use ${v.suggest.join(" / ")}` : ""}`;

const run = (cwd) => (args) => { try { return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }); } catch { return ""; } };

/** Constraints at HEAD of the repo at `cwd` (SQL / alembic files plus a git grep for constants); empty on any git failure. */
export function repoConstraints({ cwd = ".", git = run(cwd) } = {}) {
  const files = git(["ls-tree", "-r", "-z", "--name-only", "HEAD"]).split("\0").filter((p) => /\.(sql|py)$/.test(p) && !FIXTURE.test(p));
  const texts = [], consts = [];
  for (const p of files.filter((f) => /\.sql$/.test(f) || /(migrat|alembic|versions)/i.test(f)).slice(0, 5000)) { const text = git(["show", `HEAD:${p}`]); if (/\bIN\s*\(/i.test(text)) texts.push({ path: p, text }); }
  const g = git(["grep", "-I", "-n", "-E", "^[ \\t]*(export const )?[A-Z][A-Z0-9_]* *(:[^=]+)?= *[\"'][^\"']*[\"']", "HEAD", "--", "*.py", "*.ts", "*.mjs", "*.js"]);
  for (const line of g.split("\n").slice(0, 20000)) {
    const m = /^HEAD:(.+?):(\d+):(.*)$/.exec(line), c = m && !FIXTURE.test(m[1]) && new RegExp(CONST.source, "m").exec(m[3]);
    if (c) consts.push({ name: c[1], value: c[3], path: `${m[1]}:${m[2]}` });
  }
  const out = extractConstraints(texts), vals = new Set(out.tables.flatMap((x) => x.allowed));
  return { tables: out.tables, constants: consts.filter((c) => vals.has(c.value)) };
}

/** Violations in the files added or modified `base...HEAD`; `[]` when there is nothing to compare. */
export function enumLiteralFindings({ cwd = ".", base, git = run(cwd) } = {}) {
  const names = git(["diff", "--name-only", "--diff-filter=AM", "-z", `${base}...HEAD`]).split("\0").filter((p) => CODE.test(p));
  if (!names.length) return [];
  const constraints = repoConstraints({ cwd, git });
  if (!constraints.tables.length) return [];
  return findLiteralViolations(names.map((p) => ({ path: p, text: git(["show", `HEAD:${p}`]) })), constraints);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const a = process.argv.slice(2), at = (f) => a[a.indexOf(f) + 1];
  const cwd = a.includes("--repo") ? at("--repo") : ".";
  if (a.includes("--facts")) console.log(JSON.stringify(repoConstraints({ cwd })));
  else if (a.includes("--base")) console.log(JSON.stringify(enumLiteralFindings({ cwd, base: at("--base") })));
  else { console.error("usage: enumconstraints.mjs --facts | --base <ref> [--repo DIR]"); process.exit(2); }
}
