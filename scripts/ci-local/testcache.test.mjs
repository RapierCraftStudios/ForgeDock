// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { makeCtx, filterCached, recordPasses } from "./testcache.mjs";

const CMD = "node --test";
let repo; let dir;
const w = (f, s) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), s); };
const ctx = () => makeCtx(repo, CMD, { testCacheDir: dir });

describe("per-test result cache (#6374)", () => {
  before(() => {
    repo = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "tc-repo-"));
    dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "tc-cache-"));
    spawnSync("git", ["-C", repo, "init", "-q"]);
    w("src/a.mjs", "export const a = 1;\n");
    w("src/unrelated.mjs", "export const u = 1;\n");
    w("test/a.test.mjs", "import { a } from '../src/a.mjs';\n");
    w("test/b.test.mjs", "import { u } from '../src/unrelated.mjs';\n");
    w("test/scan.test.mjs", "execSync('git ls-files');\n");
  });

  it("misses first, hits after a recorded pass with unchanged inputs", () => {
    assert.deepEqual(filterCached(ctx(), ["test/a.test.mjs"]).run, ["test/a.test.mjs"]);
    assert.equal(recordPasses(ctx(), ["test/a.test.mjs"]), 1);
    assert.deepEqual(filterCached(ctx(), ["test/a.test.mjs"]).cached, ["test/a.test.mjs"]);
  });

  it("misses when a dependency of the test changes, hits when an unrelated file changes", () => {
    recordPasses(ctx(), ["test/a.test.mjs", "test/b.test.mjs"]);
    w("src/a.mjs", "export const a = 2;\n");
    const r = filterCached(ctx(), ["test/a.test.mjs", "test/b.test.mjs"]);
    assert.deepEqual(r.run, ["test/a.test.mjs"]);
    assert.deepEqual(r.cached, ["test/b.test.mjs"]);
  });

  it("never caches a test that was not recorded (failures are not stored)", () => {
    w("test/c.test.mjs", "import { a } from '../src/a.mjs';\n");
    assert.deepEqual(filterCached(ctx(), ["test/c.test.mjs"]).run, ["test/c.test.mjs"]);
  });

  it("a different command is a different key", () => {
    recordPasses(ctx(), ["test/b.test.mjs"]);
    const other = makeCtx(repo, "node --test --other", { testCacheDir: dir });
    assert.deepEqual(filterCached(other, ["test/b.test.mjs"]).run, ["test/b.test.mjs"]);
  });

  it("a test that scans the tree has unknown inputs: never recorded, never hit", () => {
    assert.equal(recordPasses(ctx(), ["test/scan.test.mjs"]), 0);
    assert.deepEqual(filterCached(ctx(), ["test/scan.test.mjs"]).run, ["test/scan.test.mjs"]);
  });
});
