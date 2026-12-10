// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6536: lanes on a silent pool agent are re-placed after adopt_grace_min instead of requeueing forever. The lane side runs the real
// providerLanes + ledger against an in-memory two-agent pool; the router fence/placement and the agent fence run the real router and agent.
import { test } from "node:test";
import assert from "node:assert/strict";
import { providerLanes } from "../lean/execution.mjs";
import { makeLedger } from "../lean/ledger.mjs";
import { createRouter } from "../pool/router.mjs";
import { createAgent } from "../pool/agent.mjs";
import { remoteProvider, httpTransport } from "../lean/sandbox-remote.mjs";
import { join } from "node:path";
import { tmpDir } from "./_tmp.mjs";

const quiet = { info() {}, warn() {}, error() {} };
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const spec = (id) => ({ id, issue: 1, batch: "b1", repo: { slug: "o/r", url: "https://github.com/o/r.git", ref: "staging" }, command: ["forgedock", "run-issue", "1"], result_file: "/result/1.json" });
const request = (handle, method, url, token, body) => new Promise((resolve) => {
  const raw = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  handle({ async *[Symbol.asyncIterator]() { yield* raw; }, method, url, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, socket: { remoteAddress: "127.0.0.1" } },
    { writeHead(s) { this.s = s; }, setHeader() {}, write() {}, end(b) { let d = null; try { d = JSON.parse(String(b)); } catch { /* not json */ } resolve({ status: this.s, body: d }); } });
});

/** In-memory pool: `mrdubey` holds sandbox 1 and goes silent; `legion` is healthy. A sandbox on a silent agent answers like the router does: agent offline. */
function fakePool({ silentMs }) {
  const st = { silent: false, boxes: new Map(), starts: [], fenced: [], torn: [], polls: 0, decisions: [] };
  const down = () => Object.assign(new Error("agent offline (no recent poll)"), { status: 503 });
  const provider = {
    name: "remote", idFor: (n) => `fdrsbx-b-${n}`,
    async start({ issue, args }) { const id = `fdrsbx-b-${issue}`, agent = st.silent ? "legion" : "mrdubey"; st.boxes.set(id, { agent }); st.starts.push({ id, agent, args }); return { id, agent }; },
    async fetchResult(h) { const b = st.boxes.get(h.id); st.polls++; if (!b) return null; if (b.agent === "mrdubey" && st.silent) throw down(); return b.agent === "legion" ? { terminalReason: "merged", pr: 7 } : null; },
    async status(h) { const b = st.boxes.get(h.id); if (b?.agent === "mrdubey" && st.silent) throw down(); return b ? "running" : "gone"; },
    async agentSilentMs(h) { const b = st.boxes.get(h.id); return b ? { agent: b.agent, ms: b.agent === "mrdubey" && st.silent ? silentMs() : null } : null; },
    async fence(h) { const b = st.boxes.get(h.id); if (!b || !(b.agent === "mrdubey" && st.silent)) return false; st.fenced.push({ id: h.id, agent: b.agent }); st.boxes.delete(h.id); return true; },
    async teardown(h) { st.torn.push(h.id); st.boxes.delete(h.id); return true; },
  };
  return { st, provider };
}
test("silent agent: lane re-placed after grace", async () => {
  let silent = 0;
  const { st, provider } = fakePool({ silentMs: () => silent });
  const decisions = [];
  // the lane is already running on mrdubey (an earlier dispatcher started it); this dispatcher adopts it
  const h = { provider: "remote", id: provider.idFor(1), issue: 1, startedAt: 1 };
  st.boxes.set(h.id, { agent: "mrdubey" }); st.silent = true;
  const led = makeLedger({ root: tmpDir("adopt-grace-ledger2-"), batch: "b", lane: "sandbox-1", owner: "t", issue: 1 });
  led.register("sandbox", h.id, { provider: "remote", handle: h });
  const l2 = providerLanes({ provider, laneArgs: () => ["--lane", "staging"], ledgerFor: () => led, pollMs: 1, sleep: async () => {}, unreachableWindowMs: 10, adoptGraceMs: 600000, onReplaced: (d) => decisions.push(d) });
  let deferrals = 0;
  silent = 120000; // 2 min: inside the grace window, the loop is the old one and is bounded by it
  for (let i = 0; i < 3; i++) { const r = await l2.runOne(1, null); assert.equal(r.code, "sandbox.unreachable"); deferrals++; }
  assert.equal(st.fenced.length, 0, "nothing is fenced inside the grace window");
  assert.equal(st.starts.length, 0);
  silent = 601000; // past adopt_grace_min
  st.silent = true;
  // the replacement lands on the healthy agent: after the fence mrdubey is no longer chosen
  const origStart = provider.start;
  provider.start = async (a) => { const id = provider.idFor(a.issue); st.boxes.set(id, { agent: "legion" }); st.starts.push({ id, agent: "legion", args: a.args }); return { id, agent: "legion" }; };
  const r = await l2.runOne(1, null);
  provider.start = origStart;
  assert.equal(r.terminalReason, "merged", "the lane completes on the healthy agent");
  assert.equal(deferrals, 3, "no requeue past the grace window");
  assert.deepEqual(st.fenced, [{ id: provider.idFor(1), agent: "mrdubey" }]);
  assert.equal(st.starts.length, 1);
  assert.equal(st.starts[0].agent, "legion");
  assert.equal(decisions.length, 1);
  assert.deepEqual([decisions[0].oldHost, decisions[0].newHost, decisions[0].offlineMs], ["mrdubey", "legion", 601000]);
});

test("replaced lane resumes from pushed branch", async () => {
  // the fresh sandbox gets the same lane args; run-issue itself resumes an open PR / remote branch (bin/lean/lean.mjs "resume an open PR / remote branch")
  const { st, provider } = fakePool({ silentMs: () => 700000 });
  const h = { provider: "remote", id: provider.idFor(1), issue: 1, startedAt: 1 };
  st.boxes.set(h.id, { agent: "mrdubey" }); st.silent = true;
  const led = makeLedger({ root: tmpDir("adopt-grace-ledger3-"), batch: "b", lane: "sandbox-1", owner: "t", issue: 1 });
  led.register("sandbox", h.id, { provider: "remote", handle: h });
  provider.start = async (a) => { st.boxes.set(a.issue ? provider.idFor(a.issue) : "x", { agent: "legion" }); st.starts.push({ agent: "legion", args: a.args }); return { id: provider.idFor(a.issue), agent: "legion" }; };
  const l = providerLanes({ provider, laneArgs: () => ["--lane", "staging"], ledgerFor: () => led, pollMs: 1, sleep: async () => {}, unreachableWindowMs: 10, adoptGraceMs: 600000 });
  await l.runOne(1, null);
  assert.deepEqual(st.starts[0].args, ["--lane", "staging"]);
});

test("one decision per replaced lane", async () => {
  const { st, provider } = fakePool({ silentMs: () => 900000 });
  const decisions = [];
  for (const n of [1, 2]) {
    const h = { provider: "remote", id: provider.idFor(n), issue: n, startedAt: 1 };
    st.boxes.set(h.id, { agent: "mrdubey" });
  }
  st.silent = true;
  provider.start = async (a) => { const id = provider.idFor(a.issue); st.boxes.set(id, { agent: "legion" }); return { id, agent: "legion" }; };
  const root = tmpDir("adopt-grace-ledger4-");
  const ledgers = new Map();
  const ledgerFor = (n) => { if (!ledgers.has(n)) { const led = makeLedger({ root, batch: "b", lane: `sandbox-${n}`, owner: "t", issue: n }); led.register("sandbox", provider.idFor(n), { provider: "remote", handle: { provider: "remote", id: provider.idFor(n), issue: n, startedAt: 1 } }); ledgers.set(n, led); } return ledgers.get(n); };
  const l = providerLanes({ provider, laneArgs: () => [], ledgerFor, pollMs: 1, sleep: async () => {}, unreachableWindowMs: 10, adoptGraceMs: 600000, onReplaced: (d) => decisions.push(d) });
  await l.runOne(1, null); await l.runOne(2, null);
  assert.deepEqual(decisions.map((d) => d.issue), [1, 2]);
});

test("requeues bounded by grace window", async () => {
  // grace 0 (disabled) keeps the old behaviour: still deferred, nothing fenced, sandbox kept
  const { st, provider } = fakePool({ silentMs: () => 999999999 });
  const h = { provider: "remote", id: provider.idFor(1), issue: 1, startedAt: 1 };
  st.boxes.set(h.id, { agent: "mrdubey" }); st.silent = true;
  const led = makeLedger({ root: tmpDir("adopt-grace-ledger5-"), batch: "b", lane: "sandbox-1", owner: "t", issue: 1 });
  led.register("sandbox", h.id, { provider: "remote", handle: h });
  const l = providerLanes({ provider, laneArgs: () => [], ledgerFor: () => led, pollMs: 1, sleep: async () => {}, unreachableWindowMs: 10, adoptGraceMs: 0 });
  const r = await l.runOne(1, null);
  assert.equal(r.code, "sandbox.unreachable");
  assert.equal(st.fenced.length, 0);
  assert.equal(st.torn.length, 0, "the kept sandbox is not torn down");
});

function routerFixture() {
  const up = { ok: true };
  let t = 5_000_000;
  const calls = [];
  const fetchFn = async (url, init) => {
    const u = new URL(url);
    calls.push({ host: u.host, line: `${init.method} ${u.pathname}`, body: typeof init.body === "string" ? JSON.parse(init.body) : null });
    if (u.pathname === "/capacity") return u.host === "big:7711" && !up.ok ? Promise.reject(new Error("fetch failed")) : json(200, { cpus_free: 8, mem_free_gb: 16, active: 0 });
    if (u.pathname === "/sandboxes" && init.method === "POST") return json(201, { id: JSON.parse(init.body).spec.id, state: "running" });
    return json(200, { state: "running" });
  };
  const router = createRouter({ state_dir: tmpDir("adopt-grace-router-"), lane: { cpus: 2, mem_gb: 3 }, enroll_token: "e", forgedock_token: "fd", abandon_after_s: 1800, repos: {} }, { fetchFn, now: () => t, log: quiet });
  router.store.data.agents.big = { url: "http://big:7711", token: "t" };
  return { router, calls, up, advance: (ms) => { t += ms; }, lines: () => calls.map((c) => c.line) };
}

test("fenced return preserved", async () => {
  const f = routerFixture();
  await f.router.launch({ ...spec("fdrsbx-b-1") });
  // answering agent: refused
  assert.equal((await request(f.router.handle, "POST", "/sandboxes/fdrsbx-b-1/fence", "fd", {})).status, 409);
  // the agent stops answering
  const down = routerFixture();
  await down.router.launch({ ...spec("fdrsbx-b-1") });
  down.up.ok = false;
  const fenced = await request(down.router.handle, "POST", "/sandboxes/fdrsbx-b-1/fence", "fd", {});
  assert.equal(fenced.status, 200);
  assert.equal((await request(down.router.handle, "GET", "/sandboxes/fdrsbx-b-1", "fd")).status, 404, "the id is free for the re-placed lane");
  assert.ok(!down.lines().includes("DELETE /sandboxes/fdrsbx-b-1"), "nothing is deleted on the agent");
  down.advance(5_000_000); // far past abandon_after_s: the old reaper would DELETE it
  await down.router.tick();
  assert.ok(!down.lines().some((l) => l.startsWith("DELETE ")), "a fenced sandbox is never destroyed");
  // the agent: fence stops the lane, keeps the directory, refuses a lease and a relaunch
  const docker = { runs: [], kills: [], removed: [], async run(a) { this.runs.push(a); return "cid"; }, async inspect() { return { running: true, exitCode: 0, startedAt: new Date().toISOString(), finishedAt: "" }; }, async kill(n, s) { this.kills.push([n, s]); return true; },
    async pause() {}, async unpause() {}, async remove(n) { this.removed.push(n); }, async listLabelled() { return []; }, async wipe() {}, async removeWorkDir() {}, async pruneWorkDirs() {}, async listVolumes() { return []; } };
  let now = 1_000_000;
  const agent = createAgent({ name: "a1", listen: { host: "127.0.0.1", port: 7711 }, router_url: "http://r:7710", state_dir: tmpDir("adopt-grace-agent-"), allow_cpus: 16, allow_mem_gb: 32, lease_ttl_s: 600, token: "t", fstrim: false },
    { docker, trim: async () => ({ ok: true }), now: () => now, log: quiet, live: () => ({ ok: true, load_per_core: 0.2, mem_available_gb: 20 }), vm: () => ({ cpus: 64, mem_gb: 256, swap_gb: 0 }), hostDisk: () => null, hostMem: () => null });
  assert.equal((await agent.launch({ spec: spec("fdrsbx-b-1"), cpus: 1, mem_gb: 1 })).status, 201);
  assert.equal((await request(agent.handle, "POST", "/sandboxes/fdrsbx-b-1/fence", "t", {})).status, 200);
  assert.ok(docker.kills.length >= 1, "the lane is stopped");
  assert.equal((await request(agent.handle, "POST", "/sandboxes/fdrsbx-b-1/lease", "t", {})).status, 409, "a fenced sandbox is not renewed");
  now += 10_000_000; // lease long expired
  await agent.reap();
  const after = await request(agent.handle, "GET", "/sandboxes/fdrsbx-b-1", "t");
  assert.equal(after.status, 200, "the sandbox record survives the reaper (an expired lease would have destroyed it: 404 gone)");
  assert.equal(docker.removed.length, 0, "no container was removed by the reaper");
  assert.equal((await agent.launch({ spec: spec("fdrsbx-b-1"), cpus: 1, mem_gb: 1 })).status, 409, "a relaunch of the fenced id is refused");
});

test("silent agent receives no placements", async () => {
  const f = routerFixture();
  f.router.store.data.agents.sleepy = { transport: "poll", token: "x" }; // polls nobody: silent since the router started
  f.advance(10 * 60_000);
  const r = await f.router.launch({ ...spec("fdrsbx-b-3") });
  assert.equal(r.status, 201);
  const launches = f.calls.filter((c) => c.line === "POST /sandboxes");
  assert.deepEqual(launches.map((c) => c.host), ["big:7711"]);
  const agents = await request(f.router.handle, "GET", "/agents", "fd");
  const sleepy = agents.body.agents.find((a) => a.name === "sleepy");
  assert.equal(sleepy.ok, false);
  assert.ok(sleepy.silent_for_s >= 600, "the router reports how long it has been silent");
});

test("direct agent silence: silent_for_s counts from the last answered probe (#6911)", async () => {
  const f = routerFixture();
  await f.router.launch({ ...spec("fdrsbx-b-1") });
  const view = async () => (await request(f.router.handle, "GET", "/agents", "fd")).body.agents.find((a) => a.name === "big");
  assert.equal((await view()).ok, true);
  f.up.ok = false; // the direct agent stops answering
  f.advance(11 * 60_000);
  const big = await view();
  assert.equal(big.ok, false);
  assert.ok(big.silent_for_s >= 600, "a direct agent reports how long it has been silent");
  const fenced = await request(f.router.handle, "POST", "/sandboxes/fdrsbx-b-1/fence", "fd", {});
  assert.equal(fenced.status, 200);
  assert.ok(fenced.body.silent_for_s >= 600, "fence reports the silence the lane's grace check compares against");
});

test("direct agent stops answering: lane re-placed on another agent after the grace, old record fenced not deleted (#6911)", async () => {
  let t = 5_000_000;
  const hosts = { "big:7711": { up: true, boxes: new Set() }, "small:7711": { up: true, boxes: new Set() } };
  const calls = [];
  const fetchFn = async (url, init) => {
    const u = new URL(url), h = hosts[u.host];
    calls.push({ host: u.host, line: `${init.method} ${u.pathname}` });
    if (!h.up) throw new Error("fetch failed");
    if (u.pathname === "/capacity") return json(200, { cpus_free: 8, mem_free_gb: 16, active: 0 });
    if (u.pathname === "/sandboxes" && init.method === "POST") { const id = JSON.parse(init.body).spec.id; h.boxes.add(id); return json(201, { id, state: "running" }); }
    if (u.pathname.endsWith("/result")) return u.host === "small:7711" ? json(200, { terminalReason: "merged", pr: 7 }) : json(404, {});
    return json(200, { state: "running" });
  };
  const router = createRouter({ state_dir: tmpDir("adopt-grace-router-"), lane: { cpus: 2, mem_gb: 3 }, enroll_token: "e", forgedock_token: "fd", abandon_after_s: 1800, repos: {} }, { fetchFn, now: () => t, log: quiet });
  router.store.data.agents.big = { url: "http://big:7711", token: "t" };
  // the real remote provider talks to the real router (in-process): only the agents' network and the clock are substituted
  const routerFetch = async (url, init) => { const u = new URL(url); const r = await request(router.handle, init.method, u.pathname + u.search, "fd", init.body ? JSON.parse(init.body) : undefined); return json(r.status, r.body); };
  const provider = remoteProvider({ batch: { id: "b", logFile: () => join(tmpDir("adopt-grace-log-"), "x.log") }, repo: "o/r", settings: {}, transport: httpTransport({ endpoint: "http://router", token: "fd", fetchFn: routerFetch }), env: {}, credentials: () => "" });
  const h = await provider.start({ issue: 1, args: ["--lane", "staging"] });
  assert.ok(hosts["big:7711"].boxes.has(provider.idFor(1)), "the lane starts on big");
  const led = makeLedger({ root: tmpDir("adopt-grace-ledger6-"), batch: "b", lane: "sandbox-1", owner: "t", issue: 1 });
  led.register("sandbox", h.id, { provider: "remote", handle: h });
  const decisions = [];
  const lanes = providerLanes({ provider, laneArgs: () => ["--lane", "staging"], ledgerFor: () => led, pollMs: 1, sleep: async () => {}, unreachableWindowMs: 10, adoptGraceMs: 600000, onReplaced: (d) => decisions.push(d) });
  hosts["big:7711"].up = false; // the direct agent goes down; a healthy one joins
  router.store.data.agents.small = { url: "http://small:7711", token: "t" };
  t += 120_000;
  assert.equal((await lanes.runOne(1, null)).code, "sandbox.unreachable", "inside the grace the lane is deferred and its sandbox kept");
  assert.equal(decisions.length, 0);
  t += 600_000; // past adopt_grace_min
  const r = await lanes.runOne(1, null);
  assert.equal(r.terminalReason, "merged", "the lane completes on the other agent");
  assert.equal(decisions.length, 1);
  assert.deepEqual([decisions[0].oldHost, decisions[0].newHost], ["big", "small"]);
  assert.ok(hosts["small:7711"].boxes.has(provider.idFor(1)), "re-placed on the healthy agent");
  assert.ok(!calls.some((c) => c.line.startsWith("DELETE ")), "the old record is fenced, never deleted");
});
