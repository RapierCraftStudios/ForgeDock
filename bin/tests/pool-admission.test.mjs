// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #5858: pool agent admission is clamped to the VM, sized from measured usage, and counts co-tenant containers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createAgent } from "../pool/agent.mjs";
import { tmpDir } from "./_tmp.mjs";

function fakeDocker(others = {}) {
  return {
    runs: [], others, async imageLabel() { return "1.72.0"; }, // #6235: a current lane image (remote heavy backend)
    async run(args) { this.runs.push(args); return "cid"; },
    async inspect() { return { running: true, exitCode: 0, startedAt: new Date().toISOString(), finishedAt: "" }; },
    async stats(label) { return Array.isArray(label) && label.length === 0 ? this.others : {}; },
    async remove() {}, async kill() { return false; }, async listLabelled() { return []; }, async wipe() {},
    async removeWorkDir() {}, async pruneWorkDirs() {}, async listVolumes() { return []; }, async removeVolume() {},
  };
}
const spec = (id) => ({ id, issue: 1, batch: "b1", repo: { slug: "o/r", url: "https://github.com/o/r.git", ref: "staging" }, command: ["forgedock", "run-issue", "1"], result_file: "/result/1.json" });
// Recorded usage: median cpu_avg 0.5, peaks up to 5 cpus, mem_peak up to 0.7 GB.
const rows = [0.3, 0.4, 0.5, 0.5, 0.5, 0.6, 0.7].map((m, i) => ({ id: `h${i}`, repo: "o/r", cpu_avg: 0.5, cpu_peak: i === 6 ? 5 : 1.5, mem_peak_gb: m }));
function fixture({ vm = { cpus: 16, mem_gb: 11.7, swap_gb: 0 }, cfg = {}, history = [], others = {} } = {}) {
  const dir = tmpDir("cs-adm-");
  if (history.length) { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "usage-history.jsonl"), history.map((r) => JSON.stringify(r)).join("\n") + "\n"); }
  const warns = [], docker = fakeDocker(others);
  const log = { info() {}, warn: (m) => warns.push(m), error() {} };
  const agent = createAgent({ name: "a1", listen: { host: "127.0.0.1", port: 7711 }, router_url: "http://router:7710", state_dir: dir, allow_cpus: 16, allow_mem_gb: 28, lease_ttl_s: 600, token: "t", elastic_lanes: false, ...cfg }, { docker, now: () => 1_000_000, log, hostDisk: () => null, live: () => ({ ok: true }), vm: () => vm });
  return { agent, docker, warns };
}
async function admitted(agent, n, slice = { cpus: 1, mem_gb: 0.4 }) {
  let ok = 0, last = null;
  for (let i = 0; i < n; i++) { const r = await agent.launch({ spec: spec(`l${i}`), ...slice }); if (r.status === 201) ok++; else { last = r; break; } }
  return { ok, last };
}

test("clamps advertised capacity to the VM minus host reserve and warns once", () => {
  const { agent, warns } = fixture();
  const c = agent.capacity();
  assert.ok(c.mem_total_gb <= 11.7 - 1, `total ${c.mem_total_gb}`);
  assert.equal(c.mem_total_gb, 10.5);
  assert.equal(c.cpus_total, 16);
  assert.equal(c.clamped, true);
  assert.deepEqual(c.configured, { cpus: 16, mem_gb: 28 });
  agent.capacity();
  assert.equal(warns.filter((w) => /exceeds the VM/.test(w)).length, 1);
});

test("status payload shows effective and configured capacity", () => {
  const { agent } = fixture({ cfg: { allow_cpus: 32, host_reserve_mem_gb: 2 } });
  const c = agent.capacity();
  assert.equal(c.cpus_total, 16);
  assert.equal(c.mem_total_gb, 9.7);
  assert.deepEqual(c.configured, { cpus: 32, mem_gb: 28 });
  assert.deepEqual(c.vm, { cpus: 16, mem_gb: 11.7, swap_gb: 0 });
});

test("admission estimate uses p90 mem_peak and p75 cpu_avg with slice floor", async () => {
  const { agent } = fixture({ history: rows });
  // 5 admitted by the 0.7 GB p90 estimate (10.5 / 0.7 = 15) -> fill, then the next is refused with the typed code.
  const r = await admitted(agent, 20);
  assert.equal(r.ok, 15);
  assert.equal(r.last.body.code, "pool.projected_peak");
  // A tiny-usage repo keeps the slice as its estimate.
  const tiny = fixture({ history: rows.map((x) => ({ ...x, mem_peak_gb: 0.05, cpu_avg: 0.01 })) });
  const t = await admitted(tiny.agent, 40, { cpus: 0.25, mem_gb: 0.4 });
  assert.equal(t.ok, 26); // floor(10.5 / 0.4)
});

test("projected peak follows measured cpu below the slice (#6531)", async () => {
  const hist = (repo, cpu) => rows.map((x, i) => ({ ...x, id: `${repo}${i}`, repo, mem_peak_gb: 0.05, cpu_avg: cpu }));
  const { agent } = fixture({ vm: { cpus: 4, mem_gb: 64, swap_gb: 0 }, cfg: { allow_cpus: 3.5, allow_mem_gb: 56 }, history: [...hist("o/hog", 3), ...hist("o/r", 0.16)] });
  const hog = { ...spec("hog"), repo: { ...spec("x").repo, slug: "o/hog" } };
  assert.equal((await agent.launch({ spec: hog, cpus: 1, mem_gb: 0.4 })).status, 201); // projected 3.05 cpus
  // o/r measured p75 0.16 + 0.05 margin: 3.05 + 0.21 fits 3.5 cpus; the 1-cpu slice (3 + 1) is refused.
  assert.equal((await agent.launch({ spec: spec("r1"), cpus: 1, mem_gb: 0.4 })).status, 201);
});

test("admission is bounded by projected peak at low instantaneous load", async () => {
  const { agent } = fixture({ history: rows });
  const r = await admitted(agent, 20);
  assert.equal(r.last.status, 503);
  assert.ok(r.ok > 0 && r.ok < 20);
});

test("admits at most the sandboxes whose projected peak memory fits the VM", async () => {
  const { agent, docker } = fixture({ history: rows });
  const { ok } = await admitted(agent, 20);
  assert.ok(ok <= Math.floor(10.5 / 0.7), `admitted ${ok}`);
  assert.ok(ok > 0);
  assert.ok(docker.runs.length >= ok);
});

test("co-tenant containers are counted against free capacity", async () => {
  const { agent } = fixture({ others: { redis: { cpu: 1.5, mem_gb: 2 } } });
  await agent.reap();
  const c = agent.capacity();
  assert.equal(c.cotenant.mem_gb, 2);
  assert.equal(c.cpus_free, 14.5);
});

test("non-sandbox container memory reduces mem_free_gb", async () => {
  const base = fixture();
  const co = fixture({ others: { db: { cpu: 0, mem_gb: 2 } } });
  await co.agent.reap();
  assert.equal(base.agent.capacity().mem_free_gb - co.agent.capacity().mem_free_gb, 2);
  // and it shrinks what is admitted
  const a = await admitted(base.agent, 40, { cpus: 0.25, mem_gb: 0.4 }), b = await admitted(co.agent, 40, { cpus: 0.25, mem_gb: 0.4 });
  assert.ok(b.ok < a.ok);
});

test("unchanged capacity and admissions when config is below the VM", async () => {
  const { agent, warns } = fixture({ cfg: { allow_cpus: 4, allow_mem_gb: 6 }, history: rows.map((x) => ({ ...x, mem_peak_gb: 0.2 })) });
  const c = agent.capacity();
  assert.equal(c.cpus_total, 4); assert.equal(c.mem_total_gb, 6); assert.equal(c.clamped, false);
  assert.equal(c.cpus_free, 4); assert.equal(c.mem_free_gb, 6);
  assert.equal(warns.length, 0);
  const r = await admitted(agent, 20, { cpus: 1, mem_gb: 1.5 });
  assert.equal(r.ok, 4); // slice-bound: min(4 cpus, 6 / 1.5)
  assert.equal(r.last.body.error, "no capacity");
});

test("the load refusal carries code pool.host_load and the agent view exposes load_per_core (#5985)", async () => {
  const dir = tmpDir("cs-adm-");
  const log = { info() {}, warn() {}, error() {} };
  const live = () => ({ ok: false, reason: "load 2.4/core (> 2)", load_per_core: 2.4, mem_available_gb: 9 });
  const agent = createAgent({ name: "a1", listen: { host: "127.0.0.1", port: 7711 }, router_url: "http://router:7710", state_dir: dir, allow_cpus: 16, allow_mem_gb: 28, lease_ttl_s: 600, token: "t" }, { docker: fakeDocker({}), now: () => 1_000_000, log, live, hostDisk: () => null, vm: () => ({ cpus: 16, mem_gb: 11.7, swap_gb: 0 }) });
  const r = await agent.launch({ spec: spec("l0"), cpus: 1, mem_gb: 0.4 });
  assert.equal(r.status, 503);
  assert.equal(r.body.code, "pool.host_load");
  assert.equal(r.body.live.load_per_core, 2.4);
  const c = agent.capacity();
  assert.equal(c.load_per_core, 2.4);
  assert.equal(c.mem_available_gb, 9);
});

// #6047: elastic accounting admits on base reservations plus held heavy tokens, not each lane's projected peak.
test("elastic_lanes admits where the worst-case projection refuses, and refuses once held tokens fill capacity", async () => {
  const history = Array.from({ length: 5 }, (_, i) => ({ id: `h${i}`, repo: "o/r", cpu_avg: 0.5, cpu_peak: 1, mem_peak_gb: 4 }));
  const cfg = { allow_mem_gb: 5 };
  const flat = fixture({ cfg, history });
  assert.equal((await admitted(flat.agent, 3)).ok, 1, "flat: 4 GB peak each, so one lane fits in 5 GB");
  const el = fixture({ cfg: { ...cfg, elastic_lanes: true }, history });
  assert.equal((await admitted(el.agent, 3)).ok, 3, "elastic: base 0.4 GB each");
  const rec = (id) => el.agent.store.data.sandboxes[id];
  const now = 1_000_000;
  el.agent.store.data.heavy = { x: { sandbox: "l0", cpus: 1, mem: 2.2, at: now, expires: now + 60000 }, y: { sandbox: "l1", cpus: 1, mem: 2.2, at: now, expires: now + 60000 } };
  assert.ok(rec("l0") && rec("l1"));
  const r = await el.agent.launch({ spec: spec("l9"), cpus: 1, mem_gb: 0.4 });
  assert.equal(r.status, 503);
  assert.equal(r.body.code, "pool.projected_peak");
});

// #6204: elastic lanes are the default; admission charges the measured baseline (0.4 core / 0.3 GB), not the requested slice or the peak.
test("#6204: elastic is the default and a lane is charged its measured base, not its request", async () => {
  const history = Array.from({ length: 5 }, (_, i) => ({ id: `h${i}`, repo: "o/r", cpu_avg: 0.5, cpu_peak: 1, mem_peak_gb: 4 }));
  const el = fixture({ cfg: { allow_mem_gb: 5, elastic_lanes: undefined }, history });
  assert.equal((await admitted(el.agent, 3, { cpus: 2, mem_gb: 3 })).ok, 3, "3 lanes that asked for 2 cpu / 3 GB each fit in 5 GB on their 0.3 GB base");
  const c = el.agent.capacity ? await el.agent.capacity() : null;
  if (c) { assert.equal(c.elastic_lanes, true); assert.deepEqual(c.elastic_base, { cpus: 0.4, mem_gb: 0.3 }); }
  const off = fixture({ cfg: { allow_mem_gb: 5, elastic_lanes: false }, history });
  assert.equal((await admitted(off.agent, 3, { cpus: 2, mem_gb: 3 })).ok, 1, "elastic_lanes:false keeps worst-case accounting");
});

// #6244: a launch awaiting its image-label lookup has no sandbox record yet; the docker-dns repair must treat it as busy.
const daemonDnsSet = () => { try { const c = JSON.parse(readFileSync("/etc/docker/daemon.json", "utf8") || "{}"); return Array.isArray(c.dns) && c.dns.length > 0; } catch { return false; } };
test("#6244: the docker-dns idle probe is not reached while a launch is in flight", { skip: daemonDnsSet() && "daemon.json already pins dns: the repair returns before the idle probe" }, async () => {
  let release, listed = 0;
  const gate = new Promise((r) => { release = r; });
  const docker = { ...fakeDocker(), async imageLabel() { await gate; return "1.72.0"; }, async hasImage() { return false; }, async pull() { throw new Error("lookup registry-1.docker.io on 127.0.0.53:53: server misbehaving"); },
    async listRunning() { listed++; return ["other-container"]; } }; // never idle: the repair cannot restart the host's docker
  const agent = createAgent({ name: "a1", listen: { host: "127.0.0.1", port: 7711 }, router_url: "http://router:7710", state_dir: tmpDir("cs-dns-"), allow_cpus: 16, allow_mem_gb: 28, lease_ttl_s: 600, token: "t" }, { docker, hostDisk: () => null, now: () => 1_000_000, log: { info() {}, warn() {}, error() {} } });
  const launching = agent.launch({ spec: spec("l0"), cpus: 1, mem_gb: 0.4 });
  await new Promise((r) => setImmediate(r));
  await agent.prepullImages().catch(() => {}); // the pull fails on DNS and asks for the daemon repair
  assert.equal(listed, 0, "the repair saw a launch in flight and did not even probe the daemon");
  release();
  await launching;
});
