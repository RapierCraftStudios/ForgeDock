// Regression guard for the #6720 flow spike report: every question Q1-Q7 is answered,
// the report states that scripts/replay-bench.mjs is absent, and that claim stays true.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const report = readFileSync(join(root, 'devdocs/evidence/2026-12-08-flow-spike.md'), 'utf8');

for (const q of ['Q1', 'Q2', 'Q3', 'Q4', 'Q5', 'Q6', 'Q7']) {
  test(`spike report has a ${q} section with a table or finding`, () => {
    const m = report.match(new RegExp(`^## ${q}\\b[^\\n]*\\n([\\s\\S]*?)(?=^## |$(?![\\s\\S]))`, 'm'));
    assert.ok(m, `missing "## ${q}" heading`);
    assert.ok(m[1].trim().length > 60, `${q} section is empty`);
  });
}

test('report names recommended workflows, epic amendment and classifier agreement', () => {
  assert.match(report, /Recommended first two workflows/);
  assert.match(report, /Amend epic #6719/);
  assert.match(report, /about 76%/);
});

test('Q6 claim holds: replay-bench is absent and the report says so', () => {
  assert.equal(existsSync(join(root, 'scripts/replay-bench.mjs')), false);
  assert.match(report, /scripts\/replay-bench\.mjs` does not exist/);
});

test('negative: report does not claim replay-bench exists', () => {
  assert.doesNotMatch(report, /replay-bench\.mjs` (exists|runs unchanged)/);
});
