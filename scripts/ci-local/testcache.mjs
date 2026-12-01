// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// testcache.mjs - per-test result cache for repo CI (#6374). A test's key is the hash of its own content, the content of
// every tracked file it (transitively) names, the command, the runtime and the repo-wide config/lock files. A stored pass
// under an unchanged key is reused; only passes are stored, so a failed or flaky test is never skipped. A test whose inputs
// cannot be bounded (it enumerates the tree) has no key and always runs.

import fs from 'node:fs';
import path from 'node:path';
import { git, sha256, fileHash, homeForgeDir } from './lib.mjs';

const TREE_SCAN_RE = /\bgit\s+(ls-files|grep)\b|\bfind\s+\S+(\s+-maxdepth\s+\d+)?\s+-(name|path|iname|type)\b|\breaddirSync\b|\bglob(Sync)?\b/;
const GLOBAL_RE = /(^|\/)(package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|requirements[^/]*\.txt|poetry\.lock|pyproject\.toml|tsconfig[^/]*\.json|\.nvmrc|\.node-version)$/;
const EXTS = ['', '.mjs', '.js', '.cjs', '.ts', '.py', '.sh', '/index.js', '/index.ts', '/index.mjs', '/__init__.py'];
const MAX_FILES = 400;

export function testCacheDir(o = {}) { return o.testCacheDir || o.resultCacheDir || path.join(homeForgeDir(), 'ci-local', 'tests'); }

function trackedFiles(repo) {
  return git(repo, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']).out.split('\0').filter(Boolean);
}

// Files named by `file` (forward references): path-like tokens resolved against its directory or the repo root.
function namedFiles(repo, present, file) {
  let body = '';
  try { body = fs.readFileSync(path.join(repo, file), 'utf8'); } catch { return { files: [], tree: false }; }
  const dir = path.posix.dirname(file);
  const out = new Set();
  for (const tok of body.match(/[\w@.\/-]{2,}/g) || []) {
    for (const base of [path.posix.normalize(path.posix.join(dir, tok)), path.posix.normalize(tok)]) {
      if (base.startsWith('..') || base === file) continue;
      for (const e of EXTS) if (present.has(base + e) && base + e !== file) { out.add(base + e); break; }
    }
  }
  return { files: [...out], tree: TREE_SCAN_RE.test(body) };
}

// Input closure of one test, or null when it cannot be bounded (tree scan, too wide, unreadable).
export function closureOf(repo, present, test) {
  if (!present.has(test)) return null;
  const seen = new Set([test]); let frontier = [test];
  for (let depth = 0; depth < 4 && frontier.length; depth++) {
    const next = [];
    for (const f of frontier) {
      const r = namedFiles(repo, present, f);
      if (r.tree) return null;
      for (const n of r.files) if (!seen.has(n)) { seen.add(n); next.push(n); }
    }
    if (seen.size > MAX_FILES) return null;
    frontier = next;
  }
  return [...seen].sort();
}

export function makeCtx(repo, cmd, o = {}) {
  const tracked = trackedFiles(repo);
  const present = new Set(tracked.filter((f) => fs.existsSync(path.join(repo, f))));
  const globalHash = sha256(tracked.filter((f) => GLOBAL_RE.test(f) && present.has(f)).sort().map((f) => `${f}:${fileHash(repo, f)}`).join('\n'));
  return { repo, cmd, present, globalHash, dir: testCacheDir(o), node: process.version };
}

export function testKey(ctx, test) {
  const files = closureOf(ctx.repo, ctx.present, test);
  if (!files) return '';
  return sha256(JSON.stringify([ctx.cmd, test, ctx.node, ctx.globalHash, files.map((f) => `${f}:${fileHash(ctx.repo, f)}`)]));
}

// Split tests into those with a stored pass (cached) and those that must run.
export function filterCached(ctx, tests) {
  const cached = []; const run = [];
  for (const t of tests) {
    const k = testKey(ctx, t);
    if (k && fs.existsSync(path.join(ctx.dir, `${k}.json`))) cached.push(t); else run.push(t);
  }
  return { cached, run };
}

// Store a pass for each test. Callers pass only tests that passed.
export function recordPasses(ctx, tests) {
  let n = 0;
  fs.mkdirSync(ctx.dir, { recursive: true });
  for (const t of tests) {
    const k = testKey(ctx, t);
    if (!k) continue;
    fs.writeFileSync(path.join(ctx.dir, `${k}.json`), JSON.stringify({ test: t, cmd: ctx.cmd.slice(0, 300), ts: Date.now() }));
    n++;
  }
  return n;
}

// CLI: test-cache filter|record --repo R --cmd C --tests "a b" [--json]
export function testCache(mode, o) {
  if (!['filter', 'record'].includes(mode)) { console.error('ci-local test-cache: usage: test-cache filter|record --cmd CMD --tests "a b"'); return 2; }
  if (!o.cmd || !o.tests) { console.error('ci-local test-cache: --cmd and --tests are required'); return 2; }
  const repo = path.resolve(o.repo);
  if (git(repo, ['rev-parse', '--show-toplevel']).code !== 0) { console.error(`ci-local test-cache: not a git repository: ${repo}`); return 2; }
  const ctx = makeCtx(repo, o.cmd, o);
  if (mode === 'record') { const n = recordPasses(ctx, o.tests); console.log(o.json ? JSON.stringify({ recorded: n }) : `recorded ${n}`); return 0; }
  const r = filterCached(ctx, o.tests);
  if (o.json) console.log(JSON.stringify(r, null, 2)); else for (const t of r.run) console.log(t);
  return 0;
}
