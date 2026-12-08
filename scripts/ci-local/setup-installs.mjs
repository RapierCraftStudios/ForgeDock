// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// setup-installs.mjs - #6644: the packages a repo's CI workflows install in setup steps, read through the ci-local adapters
// (every CI system they cover). Deterministic: no model call. The hash keys the depcache / lane-image pre-install.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { buildPlan } from './plan.mjs';
import { parseSetupInstall } from './adapters/common.mjs';

/** Setup installs of a plan's jobs: { installs, skipped, hash }. Skipped commands (outside the allowlist or safe form) are listed, never run. */
export function scanSetupInstalls(jobs) {
  const seen = new Map(); const skipped = [];
  for (const job of jobs || []) {
    for (const step of job.steps || []) {
      if (step.kind !== 'install') continue;
      const p = parseSetupInstall(step.command);
      if (!p) continue;
      if (p.skip) { skipped.push({ job: job.id, step: step.name, command: p.line, reason: p.skip }); continue; }
      if (!seen.has(p.line)) seen.set(p.line, { eco: p.eco, specs: p.specs, line: p.line, job: job.id, step: step.name });
    }
  }
  const installs = [...seen.values()].sort((a, b) => (a.line < b.line ? -1 : 1));
  return { installs, skipped, hash: setupHash(installs) };
}

/** Key of an install set: sha256 of the sorted extracted install lines (empty set -> ''). */
export function setupHash(installs) {
  if (!installs.length) return '';
  return createHash('sha256').update(`v1\0${installs.map((i) => i.line).join('\n')}`).digest('hex').slice(0, 16);
}

/** Scan a repo checkout through the adapters (buildPlan reads the CI definitions of `opts.repo`). */
export function scanRepoSetupInstalls(opts) {
  return scanSetupInstalls(buildPlan(opts).jobs);
}

/** [cmd, args, extraEnv] installing one extracted install into `d` (a directory outside the worktree); each ecosystem gets its own subdirectory. */
export function setupInstallArgv(i, d) {
  switch (i.eco) {
    case 'pip': return ['python3', ['-m', 'pip', 'install', '--disable-pip-version-check', '--target', path.join(d, 'py'), ...i.specs], {}];
    case 'npm': return ['npm', ['install', '--no-audit', '--no-fund', '--prefix', path.join(d, 'node'), ...i.specs], {}];
    case 'cargo': return ['cargo', ['install', '--root', path.join(d, 'cargo'), ...i.specs], {}];
    default: return ['go', ['install', ...i.specs], { GOBIN: path.join(d, 'go', 'bin') }];
  }
}

/** The env a replayed job needs to see what `d` holds ({PATH, PYTHONPATH, NODE_PATH} entries for the subdirectories that exist, or all of them with `all`). */
export function setupProvidedEnv(d, { all = false } = {}) {
  const has = (x) => all || fs.existsSync(x);
  const dirs = [path.join(d, 'py', 'bin'), path.join(d, 'node', 'node_modules', '.bin'), path.join(d, 'cargo', 'bin'), path.join(d, 'go', 'bin')].filter(has);
  const e = {};
  if (dirs.length) e.PATH = dirs.join(path.delimiter);
  if (has(path.join(d, 'py'))) e.PYTHONPATH = path.join(d, 'py');
  if (has(path.join(d, 'node', 'node_modules'))) e.NODE_PATH = path.join(d, 'node', 'node_modules');
  return e;
}

/** Store layout shared with bin/lean/depcache.mjs: <depcache root>/<repo namespace>/setup/setup-<hash>/manifest.json (complete only once the manifest exists). */
export const setupDir = (nsRoot, hash) => path.join(nsRoot, 'setup', `setup-${hash}`);

/** The manifest {hash, lines, env} of a pre-installed set, from any repo namespace under the depcache root; null when absent. */
export function findProvided(root, hash) {
  if (!hash) return null;
  try {
    for (const ns of fs.readdirSync(root)) {
      const f = path.join(setupDir(path.join(root, ns), hash), 'manifest.json');
      try { const m = JSON.parse(fs.readFileSync(f, 'utf8')); if (m.hash === hash) return m; } catch { /* not in this namespace */ }
    }
  } catch { /* no depcache */ }
  return null;
}

/** The recorded pre-install failure {step, line, reason} for an install set (depcache writes it beside the store); null when none. */
export function findSetupFailure(root, hash) {
  if (!hash) return null;
  try {
    for (const ns of fs.readdirSync(root)) {
      try { return JSON.parse(fs.readFileSync(`${setupDir(path.join(root, ns), hash)}.failed.json`, 'utf8')); } catch { /* not in this namespace */ }
    }
  } catch { /* no depcache */ }
  return null;
}
