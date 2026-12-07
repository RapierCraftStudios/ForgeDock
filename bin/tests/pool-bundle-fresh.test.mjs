// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6615: the router ships the bundle list of the tree on disk (not its start-time list), the agent keeps its old tree when
// the new one cannot import, and `pool upgrade --wait` returns only once the agent reports the target version.
import { tmpDir } from "./_tmp.mjs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { bundlePathsOf, AGENT_BUNDLE_PATHS } from "../pool/router.mjs";
import { assertTreeImports } from "../pool/agent.mjs";
import { poolFromCli } from "../engine-cli.mjs";

const tree = (name, files) => {
  const dir = tmpDir(name);
  for (const [f, c] of Object.entries(files)) { mkdirSync(join(dir, f, ".."), { recursive: true }); writeFileSync(join(dir, f), c); }
  return dir;
};

describe("pool bundle freshness (#6615)", () => {
  it("fresh manifest: a router serving an N+1 tree ships N+1's path list", async () => {
    const dir = tree("fresh-manifest-", { "bin/pool/router.mjs": 'export const AGENT_BUNDLE_PATHS = ["package.json", "bin/pool", "bin/lean/new-dep.mjs"];' });
    assert.deepEqual(await bundlePathsOf(dir), ["package.json", "bin/pool", "bin/lean/new-dep.mjs"]);
    assert.ok(!AGENT_BUNDLE_PATHS.includes("bin/lean/new-dep.mjs"));
  });
  it("fresh manifest: an unreadable or malicious list falls back to the in-memory one", async () => {
    const bad = tree("fresh-bad-", { "bin/pool/router.mjs": 'export const AGENT_BUNDLE_PATHS = ["../etc"];' });
    assert.deepEqual(await bundlePathsOf(bad), [...AGENT_BUNDLE_PATHS]);
    assert.deepEqual(await bundlePathsOf(tree("fresh-none-", {})), [...AGENT_BUNDLE_PATHS]);
  });
  it("agent import check: a tree whose cli.mjs fails to import is rejected, a good one passes", async () => {
    const broken = tree("agent-broken-", { "bin/pool/cli.mjs": 'import "../lean/engine-skew.mjs";' });
    await assert.rejects(assertTreeImports(broken), /keeping the current tree/);
    await assertTreeImports(tree("agent-ok-", { "bin/pool/cli.mjs": "export const ok = 1;" }));
  });
  it("wait target: --wait polls until the agent reports the target version, and fails on timeout", async () => {
    const dir = tmpDir("wait-target-"); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "forgedock.token"), "T\n");
    const config = join(dir, "router.json");
    writeFileSync(config, JSON.stringify({ listen: { host: "1.2.3.4", port: 1 }, enroll_token_file: join(dir, "forgedock.token") }));
    let t = 0, status = 0;
    const mk = (versions) => async (_b, method, path) => {
      if (method === "POST") return { ok: true, status: 202, data: { target: { version: "1.80.0" } } };
      if (path === "/status") return { ok: true, status: 200, data: { agents: [{ name: "a1", engine_version: versions[Math.min(status++, versions.length - 1)] }] } };
      return { ok: true, status: 200, data: { agents: [{ name: "a1", active: 0 }] } };
    };
    const deps = (call) => ({ poolDeps: { call, sleep: async (ms) => { t += ms; }, now: () => t, pollMs: 1000, leftBehind: async () => [] } });
    const log = console.log; console.log = () => {};
    try {
      await poolFromCli(["upgrade", "a1", "--wait", "--config", config], deps(mk(["1.79.0", "1.79.0", "1.80.0"])));
      assert.equal(status, 3, "polled until the target was reported");
      status = 0; t = 0;
      await assert.rejects(poolFromCli(["upgrade", "a1", "--wait", "--timeout", "3", "--config", config], deps(mk(["1.79.0"]))), /target 1\.80\.0 not reported/);
    } finally { console.log = log; }
  });
});
