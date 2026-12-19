// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// The WSL agent started a PowerShell per memory and per battery reading (plus reg.exe per disk reading): ~12 Windows processes a minute on an
// idle 0-lane host. One resident PowerShell answers both; a 0-lane host is not probed; every admission still waits for a fresh reading.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { createHostProbe, hostDiskFree } from "../pool/health.mjs";
import { createAgent } from "../pool/agent.mjs";
import { createRouter } from "../pool/router.mjs";
import { tmpDir } from "./_tmp.mjs";

const WSL = () => "5.15.167.4-microsoft-standard-WSL2\n";
const quiet = { info() {}, warn() {}, error() {} };

/** A stand-in powershell.exe that answers each stdin query with the current host state; `mute` makes it hang. */
function fakeWindows(host = { free_gb: 20, battery: null }) {
  const w = { host, spawns: 0, queries: 0, alive: 0, mute: false, children: [] };
  w.spawnFn = (cmd, args) => {
    assert.match(cmd, /powershell\.exe$/);
    assert.deepEqual(args.slice(-2), ["-Command", "-"]);
    w.spawns++; w.alive++;
    const c = new EventEmitter(), out = new EventEmitter();
    let up = true;
    const exit = () => { if (up) { up = false; w.alive--; setImmediate(() => c.emit("exit", 0)); } };
    out.setEncoding = () => {};
    const stdin = Object.assign(new EventEmitter(), { end: exit, write: (q) => {
      w.queries++;
      if (w.mute) return;
      const text = JSON.stringify({ id: Number(/id=(\d+)/.exec(q)[1]), mem: { free_kb: w.host.free_gb * 1048576, vmmem: [] }, power: w.host.battery }) + "\r\n";
      setImmediate(() => { out.emit("data", text.slice(0, 9)); out.emit("data", text.slice(9)); }); // a reply may arrive in pieces
    } });
    Object.assign(c, { stdin, stdout: out, kill: exit, exit });
    w.children.push(c);
    return c;
  };
  return w;
}
const probeOf = (w, clock, opts = {}) => createHostProbe({ osrelease: WSL, env: {}, meminfo: () => "", readSys: () => { throw new Error("no /sys"); }, spawnFn: w.spawnFn, now: () => clock.t, ...opts });

test("one PowerShell answers every query; concurrent callers share one", async () => {
  const w = fakeWindows({ free_gb: 12, battery: { status: 1, pct: 62 } }), clock = { t: 1_000_000 }, p = probeOf(w, clock);
  const [a, b] = await Promise.all([p.refresh(0), p.refresh(0)]);
  assert.equal(a, b);
  assert.equal(a.mem.free_gb, 12);
  assert.deepEqual(a.power, { on_battery: true, percent: 62, source: "win32_battery" });
  clock.t += 29_000; await p.refresh(30_000);
  assert.equal(w.queries, 1);
  for (let i = 0; i < 20; i++) { clock.t += 30_000; w.host.free_gb = i; assert.equal((await p.refresh(30_000)).mem.free_gb, i); }
  assert.deepEqual([w.spawns, w.queries], [1, 21]);
});

test("a hung or dead PowerShell reads as unknown and is replaced on the next query", async () => {
  const w = fakeWindows(), clock = { t: 1_000_000 }, p = probeOf(w, clock, { timeoutMs: 20 });
  assert.equal((await p.refresh(0)).mem.free_gb, 20);
  w.mute = true;
  assert.equal((await p.refresh(0)).mem, null);
  assert.equal(w.alive, 0);
  w.mute = false;
  assert.equal((await p.refresh(0)).mem.free_gb, 20);
  w.children.at(-1).exit(); await new Promise((r) => setTimeout(r, 5));
  assert.equal((await p.refresh(0)).mem.free_gb, 20);
  assert.equal(w.spawns, 3);
  p.stop();
  assert.equal(w.alive, 0);
  assert.equal(p.last().mem, null);
});

test("off WSL nothing is spawned; a spawn failure is unknown", async () => {
  const w = fakeWindows(), clock = { t: 1 };
  assert.equal((await probeOf(w, clock, { osrelease: () => "6.8.0-generic\n" }).refresh(0)).mem, null);
  assert.equal(w.spawns, 0);
  assert.equal((await probeOf(w, clock, { spawnFn: () => { throw new Error("ENOENT"); } }).refresh(0)).mem, null);
});

test("hostDiskFree with a memo looks the drive up once, and again only while it is unresolved", () => {
  const memo = {}; let n = 0, reg = null;
  const read = () => hostDiskFree({ osrelease: WSL, statfs: () => ({ bavail: 1024, bsize: 1024 * 1024 }), run: () => { n++; return reg; }, env: { WSL_DISTRO_NAME: "Ubuntu" }, memo });
  assert.equal(read().path, "/mnt/c");
  reg = "HKEY_X\r\n    DistributionName    REG_SZ    Ubuntu\r\n    BasePath    REG_SZ    D:\\wsl\r\n";
  for (let i = 0; i < 5; i++) assert.equal(read().path, "/mnt/d");
  assert.equal(n, 2);
});

function agentFixture(w, cfg = {}) {
  const clock = { t: 1_000_000 }, exited = new Set();
  const docker = {
    async run() { return "cid"; }, async inspect(n) { return { running: !exited.has(n), exitCode: 0, startedAt: new Date().toISOString(), finishedAt: "" }; },
    async kill(n) { exited.add(n); return true; }, async pause() {}, async unpause() {}, async remove() {}, async listLabelled() { return []; }, async wipe() {},
    async removeWorkDir() {}, async pruneWorkDirs() {}, async listVolumes() { return []; }, async removeVolume() {},
  };
  const agent = createAgent({ name: "a1", listen: { host: "127.0.0.1", port: 7711 }, router_url: "http://router:7710", state_dir: tmpDir("cs-probe-"), allow_cpus: 16, allow_mem_gb: 32, lease_ttl_s: 6000, token: "t", fstrim: false, drain_grace_s: 0, ...cfg },
    { docker, now: () => clock.t, log: quiet, live: () => ({ ok: true }), vm: () => ({ cpus: 64, mem_gb: 256, swap_gb: 0 }), hostDisk: () => null, net: () => null, hostProbe: probeOf(w, clock) });
  return { agent, clock };
}
const spec = (id) => ({ id, issue: 1, batch: "b1", repo: { slug: "o/r", url: "https://github.com/o/r.git", ref: "staging" }, command: ["forgedock"], result_file: "/result/1.json" });
const launch = (agent, id) => agent.launch({ spec: spec(id), cpus: 1, mem_gb: 1 });
async function serve(t, handler) {
  const s = createServer(handler); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  return `http://127.0.0.1:${s.address().port}`;
}
const get = async (url) => (await fetch(url, { headers: { authorization: "Bearer t" } })).json();

test("a host the router limits to 0 lanes is never probed, and its resident PowerShell is ended", async (t) => {
  const w = fakeWindows(), { agent, clock } = agentFixture(w), url = await serve(t, agent.handle);
  assert.equal((await get(`${url}/capacity`)).host_mem_free_gb, 20);
  assert.deepEqual([w.spawns, w.alive], [1, 1]);
  for (let i = 0; i < 20; i++) { // ten minutes of reaps and router polls
    clock.t += 30_000;
    const c = await get(`${url}/capacity?max_lanes=0`);
    assert.equal("host_mem_free_gb" in c, false);
    assert.equal(c.accepting, true);
    await get(`${url}/health`);
    await agent.reap();
  }
  assert.deepEqual([w.spawns, w.queries, w.alive], [1, 1, 0]);
  w.host.free_gb = 2; // the limit is lifted: the first answer already carries a new reading
  const c = await get(`${url}/capacity`);
  assert.deepEqual([c.host_mem_free_gb, c.host_mem_low], [2, true]);
});

test("a 0-lane host still gates a direct launch on a fresh reading, and is watched while that sandbox runs", async (t) => {
  const w = fakeWindows({ free_gb: 2, battery: null }), { agent, clock } = agentFixture(w), url = await serve(t, agent.handle);
  await get(`${url}/capacity?max_lanes=0`);
  assert.equal((await launch(agent, "x1")).body.code, "pool.host_mem");
  w.host.free_gb = 20; clock.t += 30_000;
  assert.equal((await launch(agent, "x1")).status, 201);
  w.host.free_gb = 1; clock.t += 30_000;
  await agent.reap();
  assert.equal((await get(`${url}/capacity?max_lanes=0`)).mem_paused, 1);
});

test("with lanes: admission and each reap see current memory and battery from one process", async () => {
  const w = fakeWindows(), { agent, clock } = agentFixture(w);
  assert.equal((await launch(agent, "l1")).status, 201);
  for (let i = 0; i < 10; i++) { clock.t += 30_000; await agent.reap(); }
  assert.deepEqual([w.spawns, w.queries], [1, 11]);
  w.host.free_gb = 3; clock.t += 30_000;
  assert.equal((await launch(agent, "l2")).body.code, "pool.host_mem");
  w.host = { free_gb: 20, battery: { status: 1, pct: 80 } }; clock.t += 30_000;
  const r = await launch(agent, "l3");
  assert.deepEqual([r.body.code, r.body.capacity.draining_reason], ["pool.draining", "on_battery"]);
  w.host.battery = { status: 1, pct: 40 }; clock.t += 5_000; // reap never settles for a cached reading
  await agent.reap();
  assert.equal(agent.capacity().active, 0);
  assert.equal(w.spawns, 1);
});

test("an idle agent with lanes is not probed by reap, only when asked for capacity", async (t) => {
  const w = fakeWindows(), { agent, clock } = agentFixture(w), url = await serve(t, agent.handle);
  for (let i = 0; i < 10; i++) { clock.t += 30_000; await agent.reap(); }
  assert.equal(w.queries, 0);
  assert.equal((await get(`${url}/capacity`)).host_mem_free_gb, 20);
});

test("the router tells an agent about a 0-lane limit, and only that one", async () => {
  const asked = [];
  const fetchFn = async (url) => { const u = new URL(url); asked.push(u.pathname + u.search); return new Response(JSON.stringify({ cpus_free: 8, mem_free_gb: 16, active: 0 }), { status: 200 }); };
  const dir = tmpDir("cs-router-");
  const { writeFileSync } = await import("node:fs");
  writeFileSync(`${dir}/router-state.json`, "{}");
  const router = createRouter({ listen: { host: "127.0.0.1", port: 7710 }, state_dir: dir, forgedock_token: "t", enroll_token: "e", agents: { z: { max_lanes: 0 }, n: { max_lanes: 2 } } }, { fetchFn, now: () => 1_000_000, log: quiet });
  for (const name of ["z", "n"]) router.store.data.agents = { ...router.store.data.agents, [name]: { name, url: `http://${name}:7711`, token: "t" } };
  await router.status();
  assert.deepEqual(asked.sort(), ["/capacity", "/capacity?max_lanes=0"]);
});
