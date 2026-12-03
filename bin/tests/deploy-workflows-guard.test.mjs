// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// Production deploy workflows must refuse non-main refs and bound their runtime (#6418).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

for (const f of ['deploy-docs.yml', 'deploy-site.yml']) {
  const src = readFileSync(`${root}.github/workflows/${f}`, 'utf8');
  // Job-level keys sit at 4-space indent inside the `deploy:` job.
  const job = src.slice(src.indexOf('\n  deploy:\n'));

  test(`${f}: deploy job is guarded to refs/heads/main`, () => {
    assert.match(job, /^ {4}if: github\.ref == 'refs\/heads\/main'$/m);
  });

  test(`${f}: deploy job sets timeout-minutes`, () => {
    assert.match(job, /^ {4}timeout-minutes: \d+$/m);
  });

  test(`${f}: no step-level ref guard is mistaken for the job guard`, () => {
    assert.ok(job.indexOf("if: github.ref") < job.indexOf('steps:'));
  });
}
