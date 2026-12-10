import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpDir } from './tests/_tmp.mjs';

const RECALL = join(dirname(fileURLToPath(import.meta.url)), 'recall.mjs');

function makeIndex() {
  const dir = tmpDir('recall-test-');
  const cards = [1, 2].map(n => ({
    id: `card-${n}`, issue: n, kind: 'fix', status: 'active',
    title: `card ${n}`, summary: `summary ${n}`, createdAt: `2026-01-0${n}T00:00:00Z`,
  }));
  writeFileSync(join(dir, 'knowledge.jsonl'), cards.map(c => JSON.stringify(c)).join('\n') + '\n');
  writeFileSync(join(dir, 'postings.json'), '{}');
  return dir;
}

function run(dir, ...flags) {
  return spawnSync(process.execPath, [RECALL, 'zzzq', '--index', dir, '--json', ...flags], { encoding: 'utf8' });
}

test('--min-score 0 means no threshold', () => {
  const dir = makeIndex();
  const r = run(dir, '--min-score', '0');
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).length, 2);
});

test('invalid --k exits non-zero naming the flag', () => {
  const dir = makeIndex();
  for (const bad of ['-1', '0', 'abc', '1.5']) {
    const r = run(dir, '--min-score', '-1', '--k', bad);
    assert.notEqual(r.status, 0, bad);
    assert.match(r.stderr, /--k/);
  }
});

test('invalid --min-score exits non-zero naming the flag', () => {
  const dir = makeIndex();
  const r = run(dir, '--min-score', 'abc');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /--min-score/);
});
