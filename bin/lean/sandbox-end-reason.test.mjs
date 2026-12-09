// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6538: a sandbox that ends without a result carries a typed reason; infrastructure endings are deferred, only a clean exit stays an engine-error.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { classifySandboxEnd } from "../engine/sandbox-end.mjs";
import { httpTransport } from "./sandbox-remote.mjs";
import { providerLanes } from "./execution.mjs";

const reply = (routes) => async (url, init) => {
  const data = routes[`${init?.method ?? "GET"} ${new URL(url).pathname}`];
  return { ok: data !== undefined, status: data !== undefined ? 200 : 404, headers: new Headers(), text: async () => JSON.stringify(data ?? {}) };
};

describe("classifySandboxEnd", () => {
  const table = [
    [{ exitCode: 137, oomKilled: true }, "sandbox.oom"],
    [{ exitCode: 137 }, "sandbox.killed"],
    [{ exitCode: 143 }, "sandbox.killed"],
    [{ exitCode: 139 }, "sandbox.killed"],
    [{ exitCode: 1, error: "write /work: no space left on device" }, "sandbox.disk_full"],
    [{ exitCode: 1, tail: "ENOSPC: no space left" }, "sandbox.disk_full"],
    [{ gone: true }, "sandbox.agent_restart"],
    [{ exitCode: 0 }, null],
    [{ exitCode: 1 }, null],
    [{}, null],
  ];
  for (const [facts, code] of table) it(`${JSON.stringify(facts)} -> ${code}`, () => {
    const r = classifySandboxEnd(facts);
    assert.equal(r.code, code);
    assert.equal(r.infra, code !== null);
    assert.ok(r.reason.length > 0);
  });
  it("a clean exit names its exit code", () => assert.equal(classifySandboxEnd({ exitCode: 0 }).reason, "exit code 0"));
});

describe("remote result", () => {
  const t = (body) => httpTransport({ endpoint: "http://pool.test", fetchFn: reply({ "GET /sandboxes/s1/result": body }) });
  it("remote result maps oom end_reason to deferred sandbox.oom", async () => {
    const r = await t({ end_reason: "container OOM-killed (exit code 137)", code: "sandbox.oom", exit_code: 137 }).result("s1");
    assert.equal(r.terminalReason, "deferred");
    assert.equal(r.code, "sandbox.oom");
  });
  for (const code of ["sandbox.killed", "sandbox.disk_full", "sandbox.agent_restart"]) it(`maps ${code} to a deferral`, async () => {
    const r = await t({ end_reason: "x", code }).result("s1");
    assert.deepEqual([r.terminalReason, r.code], ["deferred", code]);
  });
  it("a clean exit (no code) is still no result, and the reason is kept for the engine-error detail", async () => {
    const tr = t({ end_reason: "exit code 0", exit_code: 0 });
    assert.equal(await tr.result("s1"), null);
    assert.equal(tr.endReason("s1"), "exit code 0");
  });
  it("a real result carrying no end_reason is untouched", async () => {
    assert.deepEqual(await t({ terminalReason: "merged" }).result("s1"), { terminalReason: "merged" });
  });
});

describe("wait: an ending without a result", () => {
  const lanes = (prov, logTail) => providerLanes({ provider: prov, laneArgs: () => [], ledgerFor: () => null, pollMs: 1, sleep: async () => {}, logTail });
  const prov = (extra = {}) => ({ name: "fake", idFor: (n) => `fake-${n}`, start: async ({ issue }) => ({ provider: "fake", id: `fake-${issue}`, issue, ...extra }), status: async () => "exited", fetchResult: async () => null, teardown: async () => true });
  it("exit 0 with no result stays an engine-error whose detail names the exit code", async () => {
    const r = await lanes(prov({ endReason: "exit code 0" })).runOne(7, "staging");
    assert.equal(r.terminalReason, "engine-error");
    assert.match(r.detail, /exit code 0/);
  });
  it("ENOSPC in the log tail is deferred as sandbox.disk_full", async () => {
    const r = await lanes(prov(), async () => "fatal: write error: No space left on device").runOne(7, "staging");
    assert.equal(r.terminalReason, "deferred");
    assert.equal(r.code, "sandbox.disk_full");
  });
  it("an ordinary tail with no result stays an engine-error", async () => {
    const r = await lanes(prov(), async () => "all done").runOne(7, "staging");
    assert.equal(r.terminalReason, "engine-error");
  });
});

describe("#6662: endings that carried no reason", () => {
  const gone = () => httpTransport({ endpoint: "http://r", fetchFn: async () => ({ ok: false, status: 404, headers: new Headers(), text: async () => "{}" }) });
  it("gone router: a 404 sandbox is deferred as sandbox.agent_restart with a recorded reason", async () => {
    const tr = gone();
    assert.equal(await tr.status("s1"), "gone");
    assert.match(tr.endReason("s1"), /missing on its pool agent/);
    const r = await tr.result("s1");
    assert.deepEqual([r.terminalReason, r.code], ["deferred", "sandbox.agent_restart"]);
  });
  it("#6772: relaunching a sandbox id forgets its earlier gone reading", async () => {
    const tr = gone();
    assert.equal(await tr.status("s1"), "gone");
    await tr.launch({ id: "s1" }).catch(() => {});
    assert.equal(await tr.result("s1"), null);
    assert.equal(tr.endReason("s1"), null);
  });
  it("a 404 result for a sandbox never seen gone stays null", async () => {
    assert.equal(await gone().result("s2"), null);
  });
  it("an exited sandbox with no end reason names its agent in the engine-error detail", async () => {
    const prov = { name: "fake", idFor: (n) => `fake-${n}`, start: async ({ issue }) => ({ provider: "fake", id: `fake-${issue}`, issue, agent: "mrdubey" }), status: async () => "exited", fetchResult: async () => null, teardown: async () => true };
    const r = await providerLanes({ provider: prov, laneArgs: () => [], ledgerFor: () => null, pollMs: 1, sleep: async () => {} }).runOne(7, "staging");
    assert.equal(r.terminalReason, "engine-error");
    assert.match(r.detail, /no end reason reported by agent mrdubey/);
  });
  it("a pool-agent launch failure with ENOSPC exposes a typed end reason", async () => {
    const { createAgent } = await import("../pool/agent.mjs");
    const { tmpDir } = await import("../tests/_tmp.mjs");
    const docker = { async run() { throw Object.assign(new Error("x"), { stderr: "write /work: no space left on device" }); }, async inspect() { return null; }, async remove() {}, async listLabelled() { return []; }, async listVolumes() { return []; }, async removeVolume() {}, async wipe() {}, async removeWorkDir() {}, async pruneWorkDirs() {} };
    const quiet = { info() {}, warn() {}, error() {} };
    const agent = createAgent({ name: "a1", listen: { host: "127.0.0.1", port: 7711 }, router_url: "http://router:7710", state_dir: tmpDir("cs-end-"), allow_cpus: 32, allow_mem_gb: 64, lease_ttl_s: 600, token: "t" }, { docker, now: () => 1_000_000, log: quiet, live: () => ({ ok: true }), hostDisk: () => ({ gb: 500, path: "/x" }) });
    const spec = { id: "e1", issue: 1, batch: "b1", repo: { slug: "o/r", url: "https://github.com/o/r.git", ref: "staging" }, command: ["x"], result_file: "/result/1.json" };
    await agent.launch({ spec, cpus: 1, mem_gb: 1 });
    assert.equal(agent.store.data.sandboxes.e1.endReason.code, "sandbox.disk_full");
  });
});
