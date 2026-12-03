// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { makeCtx, filterCached, recordPasses, isDynamicLoad } from "./testcache.mjs";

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
    // test -> c1 -> c2 -> c3 -> c4 -> c5 (five hops) and test -> d1 -> d2 -> d3 -> d4 (four hops, closes at the cap).
    for (let i = 1; i <= 5; i++) w(`chain/c${i}.mjs`, i < 5 ? `import './c${i + 1}.mjs';\n` : "export const end = 1;\n");
    for (let i = 1; i <= 4; i++) w(`deep/d${i}.mjs`, i < 4 ? `import './d${i + 1}.mjs';\n` : "export const end = 1;\n");
    w("test/chain.test.mjs", "import '../chain/c1.mjs';\n");
    w("test/deep.test.mjs", "import '../deep/d1.mjs';\n");
    w("test/dyn.test.mjs", "const name = process.env.M;\nconst m = require(name);\n");
    w("src/e.mjs", "export const e = 1;\n");
    w("test/e.test.mjs", "import { e } from '../src/e.mjs';\n");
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

  it("five-hop chain has no key (fails closed past the depth cap)", () => {
    const r = filterCached(ctx(), ["test/chain.test.mjs"]);
    assert.equal(r.keys["test/chain.test.mjs"], "");
    assert.equal(recordPasses(ctx(), ["test/chain.test.mjs"]), 0);
    assert.deepEqual(filterCached(ctx(), ["test/chain.test.mjs"]).run, ["test/chain.test.mjs"]);
  });

  it("a chain that closes at the depth cap still has a key and depends on its last file", () => {
    assert.notEqual(filterCached(ctx(), ["test/deep.test.mjs"]).keys["test/deep.test.mjs"], "");
    recordPasses(ctx(), ["test/deep.test.mjs"]);
    assert.deepEqual(filterCached(ctx(), ["test/deep.test.mjs"]).cached, ["test/deep.test.mjs"]);
    w("deep/d4.mjs", "export const end = 2;\n");
    assert.deepEqual(filterCached(ctx(), ["test/deep.test.mjs"]).run, ["test/deep.test.mjs"]);
  });

  it("dynamic require has no key", () => {
    assert.equal(filterCached(ctx(), ["test/dyn.test.mjs"]).keys["test/dyn.test.mjs"], "");
    assert.equal(recordPasses(ctx(), ["test/dyn.test.mjs"]), 0);
    assert.deepEqual(filterCached(ctx(), ["test/dyn.test.mjs"]).run, ["test/dyn.test.mjs"]);
  });

  it("computed-load detection: matches non-literal loads, not literal ones", () => {
    for (const s of ["require(name)", "await import(`./${n}.mjs`)", "import(p)", "require('./a' + b)", "importlib.import_module(mod)", "__import__(m)"]) assert.equal(isDynamicLoad(s), true, s);
    for (const s of ["import { a } from '../src/a.mjs';", "require('./x')", 'await import("./y.mjs")', "requireAuth(x)", "foo.require(x)", "import_module('a.b')", "my_import_module(x)"]) assert.equal(isDynamicLoad(s), false, s);
  });

  it("record uses pre-run keys: a dependency edited during the run is not stored as a pass", () => {
    const { keys, run } = filterCached(ctx(), ["test/e.test.mjs"]);
    assert.deepEqual(run, ["test/e.test.mjs"]);
    w("src/e.mjs", "export const e = 2;\n"); // edited mid-run, after the tests read the old content
    assert.equal(recordPasses(ctx(), ["test/e.test.mjs"], keys), 1);
    assert.deepEqual(filterCached(ctx(), ["test/e.test.mjs"]).run, ["test/e.test.mjs"]);
    w("src/e.mjs", "export const e = 1;\n"); // back to the content that actually ran: its pass is cached
    assert.deepEqual(filterCached(ctx(), ["test/e.test.mjs"]).cached, ["test/e.test.mjs"]);
  });

  it("test-cache CLI: filter --json emits keys and record --keys stores under them", () => {
    const cli = (args) => spawnSync(process.execPath, [fileURLToPath(new URL("./cli.mjs", import.meta.url)), "test-cache", ...args, "--repo", repo, "--cmd", CMD, "--test-cache-dir", dir], { encoding: "utf8" });
    w("src/f.mjs", "export const f = 1;\n"); w("test/f.test.mjs", "import { f } from '../src/f.mjs';\n");
    const f = cli(["filter", "--tests", "test/f.test.mjs", "--json"]);
    const { keys } = JSON.parse(f.stdout);
    assert.ok(keys["test/f.test.mjs"]);
    w("src/f.mjs", "export const f = 2;\n");
    assert.equal(JSON.parse(cli(["record", "--tests", "test/f.test.mjs", "--keys", JSON.stringify(keys), "--json"]).stdout).recorded, 1);
    assert.deepEqual(filterCached(ctx(), ["test/f.test.mjs"]).run, ["test/f.test.mjs"]);
    assert.equal(cli(["record", "--tests", "test/f.test.mjs", "--keys", "[1]"]).status, 2);
  });
});
