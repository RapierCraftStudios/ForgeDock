// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6518: host power. On battery the agent refuses new lanes (accepting:false, on_battery); below battery_floor_pct it drains running lanes
// so they requeue; AC returning resumes admission. Hosts with no battery or an unreadable probe are never gated.
import { test } from "node:test";
import assert from "node:assert/strict";
import { hostPower } from "../pool/health.mjs";
import { drainState } from "../pool/lane-target.mjs";
import { createAgent } from "../pool/agent.mjs";
import { statusTable } from "../pool/cli.mjs";
import { tmpDir } from "./_tmp.mjs";

const WSL = () => "5.15.167.4-microsoft-standard-WSL2\n";
const NATIVE = () => "6.8.0-45-generic\n";
const sysFs = (files) => (p) => { if (p in files) return files[p]; throw new Error("ENOENT"); };
const BASE = "/sys/class/power_supply";

test("hostPower parses Win32_Battery on WSL (#6518)", () => {
  const calls = [];
  const r = hostPower({ osrelease: WSL, run: (cmd, args) => { calls.push([cmd, ...args].join(" ")); return JSON.stringify({ status: 1, pct: 62 }); }, env: {}, readSys: sysFs({}) });
  assert.deepEqual(r, { on_battery: true, percent: 62, source: "win32_battery" });
  assert.match(calls[0], /powershell\.exe .*Win32_Battery/);
  assert.equal(hostPower({ osrelease: WSL, run: () => JSON.stringify({ status: 2, pct: 90 }), env: {}, readSys: sysFs({}) }).on_battery, false);
});

test("hostPower reads /sys/class/power_supply on Linux and the WSL passthrough (#6518)", () => {
  const files = { [BASE]: "AC\nBAT0", [`${BASE}/AC/type`]: "Mains", [`${BASE}/AC/online`]: "0", [`${BASE}/BAT0/type`]: "Battery", [`${BASE}/BAT0/status`]: "Discharging", [`${BASE}/BAT0/capacity`]: "48" };
  assert.deepEqual(hostPower({ osrelease: NATIVE, readSys: sysFs(files) }), { on_battery: true, percent: 48, source: "sys" });
  assert.equal(hostPower({ osrelease: NATIVE, readSys: sysFs({ ...files, [`${BASE}/AC/online`]: "1" }) }).on_battery, false);
  // WSL with powershell failing falls back to /sys
  assert.equal(hostPower({ osrelease: WSL, run: () => { throw new Error("interop"); }, env: {}, readSys: sysFs(files) }).percent, 48);
});

test("hostPower is null with no battery or on error: never gated (#6518)", () => {
  assert.equal(hostPower({ osrelease: NATIVE, readSys: sysFs({ [BASE]: "AC", [`${BASE}/AC/type`]: "Mains", [`${BASE}/AC/online`]: "1" }) }), null);
  assert.equal(hostPower({ osrelease: NATIVE, readSys: sysFs({}) }), null);
  assert.equal(hostPower({ osrelease: () => { throw new Error("no /proc"); } }), null);
  assert.equal(hostPower({ osrelease: WSL, run: () => "not json", env: {}, readSys: sysFs({}) }), null);
});

test("drainState: on_battery ranks after paused and before busy (#6518)", () => {
  assert.deepEqual(drainState({ onBattery: true }), { draining: true, reason: "on_battery" });
  assert.equal(drainState({ onBattery: true, ownerPaused: true }).reason, "paused by owner");
  assert.equal(drainState({ onBattery: true, paused: true }).reason, "paused");
  assert.equal(drainState({ onBattery: true, busyForMs: 1e9 }).reason, "on_battery");
  assert.equal(drainState({ onBattery: false }).draining, false);
});

function fakeDocker() {
  return {
    runs: [], kills: [], dead: new Set(),
    async run(args) { this.runs.push(args); return "cid"; },
    async inspect(n) { return { running: !this.dead.has(n), exitCode: 0, startedAt: new Date().toISOString(), finishedAt: "" }; },
    async pause() {}, async unpause() {}, async remove() {}, async kill(n, sig) { this.kills.push([n, sig]); if (sig === "KILL") this.dead.add(n); return false; }, async listLabelled() { return []; }, async wipe() {},
    async removeWorkDir() {}, async pruneWorkDirs() {}, async listVolumes() { return []; }, async removeVolume() {},
  };
}
const quiet = { info() {}, warn() {}, error() {} };
const spec = (id) => ({ id, issue: 1, batch: "b1", repo: { slug: "o/r", url: "https://github.com/o/r.git", ref: "staging" }, command: ["forgedock", "run-issue", "1"], result_file: "/result/1.json" });
function fixture(power) {
  const docker = fakeDocker();
  const clock = { t: 1_000_000 };
  const p = { v: power };
  const agent = createAgent({ name: "a1", listen: { host: "127.0.0.1", port: 7711 }, router_url: "http://router:7710", state_dir: tmpDir("cs-bat-"), allow_cpus: 16, allow_mem_gb: 32, lease_ttl_s: 600, token: "t", fstrim: false, drain_grace_s: 0 },
    { docker, now: () => clock.t, log: quiet, live: () => ({ ok: true }), vm: () => ({ cpus: 64, mem_gb: 256, swap_gb: 0 }), hostDisk: () => null, hostMem: () => null, hostPower: () => p.v });
  return { agent, docker, clock, p };
}

test("on battery: accepting false, on_battery, power field, launch 503 pool.draining; AC resumes (#6518)", async () => {
  const { agent, clock, p } = fixture({ on_battery: true, percent: 62, source: "sys" });
  const c = agent.capacity();
  assert.equal(c.accepting, false);
  assert.equal(c.draining_reason, "on_battery");
  assert.deepEqual(c.power, { on_battery: true, percent: 62, floor_pct: 50, source: "sys" });
  const r = await agent.launch({ spec: spec("b1"), cpus: 1, mem_gb: 1 });
  assert.equal(r.status, 503);
  assert.equal(r.body.code, "pool.draining");
  p.v = { on_battery: false, percent: 63, source: "sys" };
  clock.t += 30_000; // the probe is cached for 30 s
  assert.equal(agent.capacity().accepting, true);
  assert.equal((await agent.launch({ spec: spec("b2"), cpus: 1, mem_gb: 1 })).status, 201);
});

test("no battery / unreadable probe: capacity unchanged and admitted (#6518)", async () => {
  for (const probe of [null, () => { throw new Error("hung"); }]) {
    const docker = fakeDocker();
    const agent = createAgent({ name: "a1", listen: { host: "127.0.0.1", port: 7711 }, router_url: "http://router:7710", state_dir: tmpDir("cs-bat-"), allow_cpus: 16, allow_mem_gb: 32, lease_ttl_s: 600, token: "t", fstrim: false },
      { docker, now: () => 1_000_000, log: quiet, live: () => ({ ok: true }), vm: () => ({ cpus: 64, mem_gb: 256, swap_gb: 0 }), hostDisk: () => null, hostMem: () => null, hostPower: probe ?? (() => null) });
    const c = agent.capacity();
    assert.equal(c.accepting, true);
    assert.equal("power" in c, false);
    assert.equal((await agent.launch({ spec: spec("n1"), cpus: 1, mem_gb: 1 })).status, 201);
  }
});

test("below the floor reap drains running lanes so they requeue; above it they keep running (#6518)", async () => {
  const { agent, p, clock } = fixture({ on_battery: false, percent: 80 });
  assert.equal((await agent.launch({ spec: spec("d1"), cpus: 1, mem_gb: 1 })).status, 201);
  p.v = { on_battery: true, percent: 55 };
  await agent.reap();
  assert.equal(agent.store.data.sandboxes.d1.drained, undefined);
  p.v = { on_battery: true, percent: 49 };
  await agent.reap();
  const rec = agent.store.data.sandboxes.d1;
  assert.equal(rec.state, "exited");
  assert.equal(rec.drained, "on battery 49%");
  // AC returns: the router reschedules the drained lane under the same id and the relaunch is admitted
  p.v = { on_battery: false, percent: 49 };
  clock.t += 30_000;
  assert.equal((await agent.launch({ spec: spec("d1"), cpus: 1, mem_gb: 1 })).status, 201);
});

test("pool status REASON shows the power state (#6518)", () => {
  const row = { name: "lap", ok: true, active: 0, cpus_total: 8, cpus_free: 8, mem_total_gb: 16, mem_free_gb: 16, draining: true, draining_reason: "on_battery", power: { on_battery: true, percent: 62, floor_pct: 50 } };
  const t = statusTable([row]);
  assert.match(t, /on battery 62%/);
  assert.doesNotMatch(t, /draining: on_battery/);
  assert.doesNotMatch(statusTable([{ ...row, draining: false, draining_reason: undefined, power: { on_battery: false, percent: 90, floor_pct: 50 } }]), /on battery/);
});
