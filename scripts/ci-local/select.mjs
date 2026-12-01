// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// select.mjs - standalone test selection for repo CI: one test command in, the selected command out. Same engine as
// the lane planner (scoping.mjs); falls back to the full command on unknown impact or wide fan-out (--max-ratio).

import path from 'node:path';
import { git, resolveRef, changedFiles } from './lib.mjs';
import { makeCtx, filterCached } from './testcache.mjs';
import { makeScopeCtx, scopeCommand, wideFanout } from './scoping.mjs';

export function select(o) {
  if (!o.cmd) { console.error('ci-local select: --cmd is required'); return 2; }
  const repo = path.resolve(o.repo);
  if (git(repo, ['rev-parse', '--show-toplevel']).code !== 0) { console.error(`ci-local select: not a git repository: ${repo}`); return 2; }
  const baseRef = o.base || '';
  const baseSha = baseRef ? resolveRef(repo, baseRef) : '';
  let changed; let from;
  if (o.files) { changed = o.files.slice().sort(); from = baseSha || 'HEAD'; } else { const c = changedFiles(repo, baseSha ? baseRef : ''); changed = c.files; from = c.from; }
  const sctx = makeScopeCtx({ repo, baseRef, from, changed });
  const r = wideFanout(scopeCommand(o.cmd, o.cwd || '', sctx), o.maxRatio, o.cmd);
  // --test-cache: of the selected tests, report those with a stored pass under an unchanged input hash.
  if (o.testCache && r.mode === 'scoped' && Array.isArray(r.files)) { const c = filterCached(makeCtx(repo, o.cmd, o), r.files); r.cached = c.cached; r.uncached = c.run; }
  if (o.json) console.log(JSON.stringify(r, null, 2));
  else console.log(`${r.mode}${r.selected != null ? ` ${r.selected}/${r.total}` : ''}${r.widen_reason ? ` (${r.widen_reason})` : ''}${r.cached ? ` [cached ${r.cached.length}/${r.files.length}]` : ''}: ${r.command || '(nothing to run)'}`);
  return 0;
}
