// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6530: lanes reach the agent through the docker bridge gateway; a loopback-only bind must not burn lanes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createAgent, startAgent } from "../pool/agent.mjs";
import { bridgeGateways, isLoopbackHost, probeSandboxReach } from "../pool/health.mjs";
import { tmpDir } from "./_tmp.mjs";

const quiet = { info() {}, warn() {}, error() {} };
const fakeDocker = () => ({
  runs: [], async imageLabel() { return "1.72.0"; }, async run(a) { this.runs.push(a); return "cid"; },
  async inspect() { return { running: true, exitCode: 0, startedAt: new Date().toISOString(), finishedAt: "" }; },
  async stats() { return {}; }, async remove() {}, async kill() { return false; }, async listLabelled() { return []; }, async wipe() {},
  async removeWorkDir() {}, async pruneWorkDirs() {}, async listVolumes() { return []; }, async removeVolume() {},
});
const spec = { id: "l1", issue: 1, batch: "b1", repo: { slug: "o/r", url: "https://github.com/o/r.git", ref: "staging" }, command: ["x"], result_file: "/result/1.json" };
const mk = (reach, docker = fakeDocker()) => ({ docker, agent: createAgent({ name: "a1", listen: { host: "127.0.0.1", port: 7711 }, router_url: "http://r", state_dir: tmpDir("cs-reach-"), allow_cpus: 4, allow_mem_gb: 8, token: "t", elastic_lanes: false }, { docker, log: quiet, live: () => ({ ok: true }), vm: () => ({ cpus: 64, mem_gb: 256, swap_gb: 0 }), reach }) });

test("loopback bind adds bridge listener and unreachable bridge refuses launch", async () => {
  // listener: loopback config also binds the gateway (127.0.0.2 stands in), 0.0.0.0 binds nothing extra
  const cfg = { name: "a1", listen: { host: "127.0.0.1", port: 0 }, router_url: "http://r", state_dir: tmpDir("cs-reach-"), allow_cpus: 4, allow_mem_gb: 8, token: "t", reap_interval_s: 3600 };
  const deps = { docker: fakeDocker(), log: quiet, gateways: ["127.0.0.2"], live: () => ({ ok: true }), vm: () => ({ cpus: 64, mem_gb: 256, swap_gb: 0 }) };
  const a = startAgent(cfg, deps);
  assert.equal(a.extra.length, 1);
  await new Promise((r) => a.extra[0].once("listening", r));
  assert.equal(a.extra[0].address().address, "127.0.0.2");
  a.close();
  const b = startAgent({ ...cfg, listen: { host: "0.0.0.0", port: 0 } }, deps);
  assert.equal(b.extra.length, 0);
  b.close();
  // refusal: failing probe -> 503, no docker run
  const bad = mk(async () => ({ ok: false, host: "172.17.0.1", error: "ECONNREFUSED" }));
  const r = await bad.agent.launch({ spec, cpus: 1, mem_gb: 0.4 });
  assert.equal(r.status, 503);
  assert.equal(r.body.code, "pool.sandbox_unreachable");
  assert.equal(bad.docker.runs.length, 0);
  assert.equal(bad.agent.capacity().sandbox_reach.ok, false);
  // reachable: launch unaffected
  const good = mk(async () => ({ ok: true, host: "172.17.0.1" }));
  assert.equal((await good.agent.launch({ spec, cpus: 1, mem_gb: 0.4 })).status, 201);
  assert.equal(good.agent.capacity().sandbox_reach.ok, true);
});

test("probe: 200 is reachable, refusal/non-200 are not, first working gateway wins", async () => {
  const get = async (base) => { if (base.includes("10.0.0.1")) throw Object.assign(new Error("x"), { code: "ECONNREFUSED" }); return { status: base.includes("10.0.0.3") ? 503 : 200 }; };
  assert.deepEqual(await probeSandboxReach({ gateways: ["10.0.0.1", "10.0.0.2"], port: 1, get }), { ok: true, host: "10.0.0.2" });
  assert.equal((await probeSandboxReach({ gateways: ["10.0.0.1"], port: 1, get })).error, "ECONNREFUSED");
  assert.equal((await probeSandboxReach({ gateways: ["10.0.0.3"], port: 1, get })).ok, false);
  assert.equal((await probeSandboxReach({ gateways: [], port: 1, get })).ok, false);
});

test("bridgeGateways parses docker, falls back to docker0; loopback detection", () => {
  assert.deepEqual(bridgeGateways({ run: () => "172.18.0.1 \n" }), ["172.18.0.1"]);
  assert.deepEqual(bridgeGateways({ run: () => null }), ["172.17.0.1"]);
  assert.ok(isLoopbackHost("127.0.0.1") && isLoopbackHost("localhost"));
  assert.ok(!isLoopbackHost("0.0.0.0") && !isLoopbackHost("100.1.2.3"));
});
