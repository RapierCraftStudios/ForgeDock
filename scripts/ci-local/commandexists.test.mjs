// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { commandExists } from "./lib.mjs";

test("commandExists finds real tools and rejects missing ones", () => {
  assert.equal(commandExists("git"), true);
  assert.equal(commandExists("definitely-not-a-tool-6882"), false);
});

test("commandExists treats shell metacharacters literally (#6882)", () => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "ce-"));
  const marker = path.join(dir, "pwned");
  try {
    assert.equal(commandExists(`git; touch ${marker}`), false);
    assert.equal(commandExists(`$(touch ${marker})`), false);
    assert.equal(commandExists("`touch " + marker + "`"), false);
    assert.equal(fs.existsSync(marker), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
