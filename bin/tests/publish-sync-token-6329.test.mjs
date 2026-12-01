// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6329: the staging back-sync PR must be opened with a token that can trigger required checks (SYNC_PR_TOKEN), falling back to GITHUB_TOKEN.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("publish.yml sync step uses SYNC_PR_TOKEN with a GITHUB_TOKEN fallback", () => {
  const y = readFileSync(new URL("../../.github/workflows/publish.yml", import.meta.url), "utf8");
  const sync = y.slice(y.indexOf("Back-propagate the version bump"));
  const env = y.slice(y.lastIndexOf("env:", y.indexOf("Back-propagate the version bump")), y.indexOf("Back-propagate the version bump"));
  assert.match(env, /GH_TOKEN: \$\{\{ secrets\.SYNC_PR_TOKEN \|\| secrets\.GITHUB_TOKEN \}\}/);
  assert.match(sync, /set the SYNC_PR_TOKEN secret/);
});
