// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpDir } from "../tests/_tmp.mjs";
import { missingEntries, unjustified } from "./enumerating.mjs";
import { buildDecisions, collectDecisions, loadNonMembers, matchEntry, parseDecision, renderNonMember, settleNonMembers, writeCache, readCache, cachePath, ruleSig } from "./nonmembers.mjs";

const sh = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
const put = (root, files) => { for (const [p, t] of Object.entries(files)) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), t); } };
const git = (cwd) => async (a) => sh(cwd, ...a);

const SCENARIOS = {
  "JS registry list": {
    base: { "src/reg.js": "export const alphaHandler = 1;\nexport const betaHandler = 2;\nexport const gammaHandler = 3;\n", "test/reg.test.js": "const LIST = ['alphaHandler', 'betaHandler', 'gammaHandler'];\n" },
    lane1: { "src/reg.js": "export const alphaHandler = 1;\nexport const betaHandler = 2;\nexport const gammaHandler = 3;\nexport const deltaHandler = 4;\n" },
    lane2: { "src/reg.js": "export const alphaHandler = 1;\nexport const betaHandler = 2;\nexport const gammaHandler = 3;\nexport const epsilonHandler = 5;\n" },
    symbol1: "deltaHandler", symbol2: "epsilonHandler", module: "src/reg.js", kind: "exports",
  },
  "Python __all__": {
    base: { "pkg/api.py": "__all__ = ['get_user', 'list_user', 'drop_user']\n", "tests/test_api.py": "NAMES = ['get_user', 'list_user', 'drop_user']\n" },
    lane1: { "pkg/api.py": "__all__ = ['get_user', 'list_user', 'drop_user', 'sync_user']\n" },
    lane2: { "pkg/api.py": "__all__ = ['get_user', 'list_user', 'drop_user', 'purge_user']\n" },
    symbol1: "sync_user", symbol2: "purge_user", module: "pkg/api.py", kind: "exports",
  },
  "directory-listing test": {
    base: { "plugins/alpha-plugin.js": "x", "plugins/beta-plugin.js": "x", "plugins/gamma-plugin.js": "x", "test/plugins.test.js": "const F = ['alpha-plugin.js', 'beta-plugin.js', 'gamma-plugin.js'];\n" },
    lane1: { "plugins/delta-plugin.js": "x" },
    lane2: { "plugins/epsilon-plugin.js": "x" },
    symbol1: "delta-plugin", symbol2: "epsilon-plugin", module: "plugins", kind: "files",
  },
};

function lane(d, name, files) { sh(d, "checkout", "-q", "-b", name, "main"); put(d, files); sh(d, "add", "-A"); sh(d, "commit", "-qm", name); }
const fakeGh = (comments) => async (a) => JSON.stringify(a[0] === "issue" ? [{ number: 1, comments }] : []);

describe("non-member exclusion cache (#6656)", () => {
  for (const [name, sc] of Object.entries(SCENARIOS)) {
    it(`${name}: flag, record exclusion, no flag on a second lane; rebuilds from annotations`, async () => {
      const d = tmpDir("nonmem-");
      sh(d, "init", "-q", "-b", "main"); put(d, sc.base); sh(d, "add", "-A"); sh(d, "commit", "-qm", "base");
      lane(d, "lane1", sc.lane1);
      const audit = {};
      const raw = await missingEntries({ git: git(d), cwd: d, base: "main", audit });
      assert.deepEqual(raw.map((r) => r.symbol), [sc.symbol1]);
      const notMembers = [{ symbol: sc.symbol1, test: raw[0].test, why: "not a member" }];
      assert.deepEqual(unjustified(raw, notMembers), []);
      const posts = [], events = [];
      const root = join(d, "..", `cache-${Math.random().toString(36).slice(2)}`);
      await settleNonMembers({ repo: "o/r", issue: 1, run: "r1", seen: raw, notMembers, audit, post: async (m, b) => posts.push(b), ev: (e) => events.push(e), cache: [], save: (r, e) => writeCache(r, e, { root }) });
      assert.equal(posts.length, 1);
      assert.equal(events[0].event, "NONMEMBER_RECORDED");
      assert.equal(sh(d, "status", "--porcelain").trim(), "", "no file in the target repo changes");
      // delete the cache, rebuild from the annotation: the same set
      const before = readCache("o/r", { root });
      rmSync(cachePath("o/r", root));
      const rebuilt = await loadNonMembers({ repo: "o/r", gh: fakeGh([{ body: posts[0], authorAssociation: "OWNER" }]), root });
      assert.deepEqual(rebuilt, before);
      // second lane: a similar symbol is not flagged, and the skip is reported
      sh(d, "checkout", "-q", "main");
      lane(d, "lane2", sc.lane2);
      const a2 = {};
      assert.equal((await missingEntries({ git: git(d), cwd: d, base: "main" })).length, 1, "control: flagged without the cache");
      assert.deepEqual(await missingEntries({ git: git(d), cwd: d, base: "main", excluded: rebuilt, audit: a2 }), []);
      assert.deepEqual(a2.skipped.map((s) => s.symbol), [sc.symbol2]);
      const ev2 = [];
      await settleNonMembers({ repo: "o/r", issue: 2, run: "r2", seen: [], notMembers: [], audit: a2, post: async () => assert.fail("no post"), ev: (e) => ev2.push(e), cache: rebuilt });
      assert.equal(ev2[0].event, "NONMEMBER_SKIPPED");
      // contradicting evidence: a test lists the symbol by hand, so the entry lapses
      put(d, { "test/hand.test.js": "" });
      const entry = { ...rebuilt[0], symbol: sc.symbol1 };
      const testPath = Object.keys(sc.base).find((p) => /test/.test(p));
      put(d, { [testPath]: sc.base[testPath] + `// ${sc.symbol1}\n${sc.kind === "files" ? `const X = ['${sc.symbol1}.js'];\n` : `const X = ['${sc.symbol1}'];\n`}` });
      const a3 = {};
      await missingEntries({ git: git(d), cwd: d, base: "main", excluded: [entry], audit: a3 });
      assert.equal(a3.expired?.[0]?.why, "listed-by-hand");
    });
  }

  it("an entry lapses when the group's rule changes, and a different naming shape does not match", async () => {
    const e = { v: 1, group: "src/reg.js", kind: "exports", symbol: "deltaHandler", pattern: { styles: ["camel"], tail: "handler" }, rule: ruleSig(["alphaHandler"]) };
    const c = { module: "src/reg.js", kind: "exports", rule: e.rule };
    assert.ok(matchEntry(e, { ...c, symbol: "epsilonHandler" }));
    assert.ok(!matchEntry(e, { ...c, symbol: "epsilonRunner" }), "other tail");
    assert.ok(!matchEntry(e, { ...c, symbol: "EpsilonHandler" }), "other style");
    assert.ok(!matchEntry(e, { ...c, module: "src/other.js", symbol: "epsilonHandler" }), "other group");
    assert.ok(!matchEntry(e, { ...c, rule: ruleSig(["alphaHandler", "Beta"]), symbol: "epsilonHandler" }), "rule changed");
  });

  it("round-trips a decision and ignores untrusted or malformed comments", async () => {
    const d = { v: 1, repo: "o/r", issue: 3, run: "r", group: "g", kind: "exports", symbol: "xHandler", pattern: { styles: ["camel"], tail: "handler" }, rule: "camel" };
    assert.deepEqual(parseDecision(`<!-- FORGE:NONMEMBER -->\n${renderNonMember(d)}`), d);
    assert.equal(parseDecision("<!-- FORGE:NONMEMBER {nope} -->"), null);
    assert.equal(parseDecision("plain"), null);
    const got = await collectDecisions({ gh: fakeGh([{ body: renderNonMember(d), authorAssociation: "NONE", author: { login: "mallory" } }, { body: renderNonMember(d), authorAssociation: "OWNER" }]), repo: "o/r" });
    assert.equal(got.length, 1);
    const none = await collectDecisions({ gh: fakeGh([{ body: renderNonMember(d), authorAssociation: "NONE", author: { login: "mallory" } }]), repo: "o/r" });
    assert.deepEqual(none, []);
  });

  it("an unjustified flag (no why) records nothing", () => {
    const raw = [{ symbol: "aHandler", module: "m", test: "t" }];
    assert.deepEqual(buildDecisions({ repo: "r", issue: 1, run: "x", raw, notMembers: [{ symbol: "aHandler", test: "t", why: " " }], groups: { m: { kind: "exports", rule: "camel" } } }), []);
    assert.ok(!existsSync("/nonexistent-cache"));
  });
});
