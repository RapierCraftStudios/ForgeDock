// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6284: the publish workflow's staging back-sync must end with a PR for the sync branch or fail loudly; never exit 0 without one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const wf = readFileSync(new URL("../../.github/workflows/publish.yml", import.meta.url), "utf8");
const step = wf.slice(wf.indexOf("- name: Sync version to staging"), wf.indexOf("- name: Create GitHub Release"));

test("sync step reuses an existing PR, creates one otherwise, and re-checks that one exists", () => {
  assert.match(step, /gh pr list --head "\$SYNC_BRANCH"[^\n]*\n\s+fi|gh pr list --head "\$SYNC_BRANCH"/);
  assert.equal((step.match(/gh pr list --head/g) ?? []).length, 2, "listed before and after create");
  assert.match(step, /gh pr create --base staging --head "\$SYNC_BRANCH"/);
});
test("sync step fails loudly when no PR exists and does not exit 0 after the retry loop", () => {
  const tail = step.slice(step.lastIndexOf("done"));
  assert.match(tail, /::error::/);
  assert.match(tail, /exit 1/);
  assert.doesNotMatch(tail, /exit 0/);
});
test("sync step enables auto-merge best effort", () => {
  assert.match(step, /gh pr merge "\$SYNC_PR" --auto --squash/);
});
test("a failed back-sync fails the run after the release with a run-summary entry", () => {
  assert.match(step, /id: staging_sync/);
  assert.match(step, /continue-on-error: true/);
  const after = wf.slice(wf.indexOf("- name: Report a failed staging sync"));
  assert.match(after, /steps\.staging_sync\.outcome == 'failure'/);
  assert.match(after, /GITHUB_STEP_SUMMARY/);
  assert.match(after, /exit 1/);
  assert.ok(wf.indexOf("- name: Report a failed staging sync") > wf.indexOf("- name: Create GitHub Release"), "reported after the release is created");
});
