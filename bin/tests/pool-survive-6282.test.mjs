// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6282, #6290: remote lanes survive a dispatcher restart and an agent upgrade. Router abandonment window, the shared
// upgrade safety check (version.mjs upgradeGate) on the router route and the agent, and the lane-side 7711 retry.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgent } from "../pool/agent.mjs";
import { createRouter } from "../pool/router.mjs";
import { upgradeGate, versionOf, sameVersion } from "../pool/version.mjs";
import { tmpDir } from "./_tmp.mjs";

const quiet = { info() {}, warn() {}, error() {} };
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const spec = (id) => ({ id, issue: 1, batch: "b1", repo: { slug: "o/r", url: "https://github.com/o/r.git", ref: "staging" }, command: ["forgedock", "run-issue", "1"], result_file: "/result/1.json" });

/** Drive a handler (router or agent `handle`) like http would: bearer token, JSON body. */
const request = (handle, method, url, token, body) => new Promise((resolve) => {
  const raw = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  handle({ async *[Symbol.asyncIterator]() { yield* raw; }, method, url, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, socket: { remoteAddress: "127.0.0.1" } },
    { writeHead(s) { this.s = s; }, setHeader() {}, write() {}, end(b) { let d = null; try { d = JSON.parse(String(b)); } catch { /* not json */ } resolve({ status: this.s, body: d }); } });
});

function routerFixture({ capacity = () => json(200, { cpus_free: 8, mem_free_gb: 16, active: 0 }), abandon = 1800, update = () => json(202, { ok: true }), cancel = () => {} } = {}) {
  let t = 5_000_000;
  const calls = [];
  const fetchFn = async (url, init) => {
    const u = new URL(url);
    calls.push({ line: `${init.method} ${u.pathname}`, body: typeof init.body === "string" ? JSON.parse(init.body) : null });
    if (u.pathname === "/capacity") return capacity();
    if (u.pathname === "/admin/update") return init.method === "DELETE" ? (cancel(), json(200, { ok: true, cancelled: true })) : update();
    if (u.pathname === "/sandboxes" && init.method === "POST") return json(201, { id: JSON.parse(init.body).spec.id, state: "running" });
    return json(200, { state: "running" });
  };
  const router = createRouter({ state_dir: tmpDir("cs-survive-router-"), lane: { cpus: 2, mem_gb: 3 }, enroll_token: "e", forgedock_token: "fd", abandon_after_s: abandon, repos: {} }, { fetchFn, now: () => t, log: quiet });
  router.store.data.agents.big = { url: "http://big:7711", token: "t" };
  const lines = () => calls.map((c) => c.line);
  return { router, calls, lines, advance: (ms) => { t += ms; } };
}

test("#6282: the router keeps a sandbox through a dispatcher absence shorter than abandon_after_s, and a returning dispatcher renews it", async () => {
  const { router, lines, advance } = routerFixture({ abandon: 1800 });
  await router.launch(spec("p1"));
  advance(1_790_000); // the dispatcher is restarting: nobody has polled for just under abandon_after_s
  await router.tick();
  assert.ok(lines().includes("POST /sandboxes/p1/lease"), "the agent lease is kept renewed meanwhile");
  assert.ok(!lines().includes("DELETE /sandboxes/p1"), "not abandoned inside the window");
  const back = await request(router.handle, "GET", "/sandboxes/p1", "fd"); // the new dispatcher re-adopts by id: router and agent still know it
  assert.equal(back.status, 200);
  assert.equal(back.body.state, "running");
  advance(1_000_000);
  await router.tick();
  assert.ok(!lines().includes("DELETE /sandboxes/p1"), "the adopting poll restarted the abandon clock");
  advance(1_000_000);
  await router.tick();
  assert.ok(lines().includes("DELETE /sandboxes/p1"), "a dispatcher that never returns is still reaped after the window");
});

test("upgradeGate: the one check every upgrade path shares", () => {
  assert.equal(upgradeGate({ active: 0 }).action, "now");
  assert.equal(upgradeGate({ active: 5 }).action, "refuse");
  assert.equal(upgradeGate({ active: 5, wait: true }).action, "drain");
  assert.equal(upgradeGate({ active: 5, force: true }).action, "now");
  for (const unknown of [undefined, null, "", "x", NaN]) assert.equal(upgradeGate({ active: unknown }).action, "refuse", `unknown active ${String(unknown)} is not idle`);
  assert.equal(upgradeGate({ active: undefined, force: true }).action, "now", "--now is the explicit override");
});

test("#6290: the router upgrade route refuses under active sandboxes on any host, and an unreadable capacity is not idle", async () => {
  for (const [name, capacity, want] of [
    ["active", () => json(200, { active: 5 }), 409],
    ["capacity without an active count", () => json(200, { cpus_free: 8 }), 409],
    ["capacity unreachable", () => Promise.reject(new Error("agent offline (no recent poll)")), 409],
  ]) {
    const f = routerFixture({ capacity });
    const r = await request(f.router.handle, "POST", "/agents/big/upgrade", "fd", {});
    assert.equal(r.status, want, name);
    assert.ok(!f.lines().includes("POST /admin/update"), `${name}: the agent is not restarted`);
  }
  const idle = routerFixture({ capacity: () => json(200, { active: 0 }) });
  assert.equal((await request(idle.router.handle, "POST", "/agents/big/upgrade", "fd", {})).status, 202);
  const busyWait = routerFixture({ capacity: () => json(200, { active: 5 }) });
  const w = await request(busyWait.router.handle, "POST", "/agents/big/upgrade", "fd", { wait: true });
  assert.equal(w.status, 202);
  const wb = busyWait.calls.find((c) => c.line === "POST /admin/update").body;
  assert.deepEqual([wb.force, wb.wait], [false, true]);
  assert.equal(typeof wb.target?.version, "string", "#6949: the target is passed so the agent can tell a same-version request");
  const forced = routerFixture({ capacity: () => json(200, { active: 5 }) });
  await request(forced.router.handle, "POST", "/agents/big/upgrade", "fd", { force: true });
  const fb = forced.calls.find((c) => c.line === "POST /admin/update").body;
  assert.deepEqual([fb.force, fb.wait], [true, false]);
});

function fakeDocker() {
  return { runs: [], async run(a) { this.runs.push(a); return "cid"; }, async inspect() { return { running: true, exitCode: 0, startedAt: new Date().toISOString(), finishedAt: "" }; },
    async pause() {}, async unpause() {}, async remove() {}, async kill() { return false; }, async listLabelled() { return []; }, async wipe() {}, async removeWorkDir() {}, async pruneWorkDirs() {}, async listVolumes() { return []; }, async removeVolume() {} };
}
function agentFixture() {
  const docker = fakeDocker(), clock = { t: 1_000_000 };
  const agent = createAgent({ name: "a1", listen: { host: "127.0.0.1", port: 7711 }, router_url: "http://r:7710", state_dir: tmpDir("cs-survive-agent-"), allow_cpus: 16, allow_mem_gb: 32, lease_ttl_s: 600, token: "t", fstrim: false },
    { docker, trim: async () => ({ ok: true }), now: () => clock.t, log: quiet, live: () => ({ ok: true, load_per_core: 0.2, mem_available_gb: 20 }), vm: () => ({ cpus: 64, mem_gb: 256, swap_gb: 0 }), hostDisk: () => null, hostMem: () => null });
  return { agent, docker, clock };
}

test("#6290: the agent's own /admin/update refuses under active sandboxes (no restart), whoever asks", async () => {
  const { agent } = agentFixture();
  assert.equal((await agent.launch({ spec: spec("s1"), cpus: 1, mem_gb: 1 })).status, 201);
  const r = await request(agent.handle, "POST", "/admin/update", "t", {});
  assert.equal(r.status, 409);
  assert.equal(r.body.active, 1);
  assert.equal(agent.capacity().upgrading, "idle", "no self-update started");
});

test("#6290: --wait stops admitting, keeps the running sandbox, and restarts only once it is gone", async () => {
  const { agent, docker } = agentFixture();
  assert.equal((await agent.launch({ spec: spec("w1"), cpus: 1, mem_gb: 1 })).status, 201);
  const r = await request(agent.handle, "POST", "/admin/update", "t", { wait: true });
  assert.deepEqual([r.status, r.body.pending, r.body.draining], [202, true, 1]);
  const refused = await agent.launch({ spec: spec("w2"), cpus: 1, mem_gb: 1 });
  assert.deepEqual([refused.status, refused.body.code], [503, "pool.draining"]);
  assert.equal(docker.runs.length, 1, "no new sandbox while the upgrade is pending");
  await agent.reap();
  assert.equal(agent.capacity().upgrading, "idle", "still waiting: the sandbox is active");
  assert.equal(agent.capacity().active, 1);
  assert.equal((await request(agent.handle, "GET", "/capacity", "t")).body.pending_upgrade, true);
  await agent.destroy("w1", "test"); // the last sandbox finished
  await agent.reap();
  assert.notEqual(agent.capacity().upgrading, "idle", "idle now: the pending upgrade starts");
  assert.equal(agent.capacity().pending_upgrade, undefined);
});

test("#6329: a pending upgrade waits for a launch still in flight, not just recorded sandboxes", async () => {
  const { agent, docker } = agentFixture();
  assert.equal((await agent.launch({ spec: spec("p1"), cpus: 1, mem_gb: 1 })).status, 201);
  let release; const gate = new Promise((r) => { release = r; });
  docker.hasImage = async () => { await gate; return true; }; // the next launch is admitted but still resolving its image, not yet a recorded sandbox
  const inflight = agent.launch({ spec: { ...spec("p2"), project_deps: { hash: "h", lockfiles: ["package-lock.json"] } }, cpus: 1, mem_gb: 1 });
  await new Promise((r) => setImmediate(r));
  assert.equal((await request(agent.handle, "POST", "/admin/update", "t", { wait: true })).status, 202);
  await agent.destroy("p1", "test");
  assert.equal(agent.capacity().active, 0);
  await agent.reap();
  assert.equal(agent.capacity().upgrading, "idle", "a launch is in flight: no restart yet");
  release(); await inflight;
  await agent.destroy("p2", "test");
  await agent.reap();
  assert.notEqual(agent.capacity().upgrading, "idle", "settled and idle: the upgrade starts");
});

// ---- lane side: cs-cred and cs-relay ride out a brief 7711 outage ----
const POSIX = process.platform === "win32" ? "scripts are bash" : false;
function stubCurl(failures, rc = 7) {
  const dir = tmpDir("cs-curl-");
  const counter = join(dir, "n");
  writeFileSync(counter, "0");
  const bin = join(dir, "bin"); mkdirSync(bin);
  writeFileSync(join(bin, "curl"), `#!/usr/bin/env bash
n=$(( $(cat "${counter}") + 1 )); echo $n > "${counter}"
if [ "$n" -le ${failures} ]; then echo "curl: (${rc}) Failed to connect to host.docker.internal port 7711" >&2; exit ${rc}; fi
out=""; while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift;; esac; shift; done
body='{"token":"tok-123"}'
if [ -n "$out" ] && [ "$out" != /dev/null ]; then printf '%s' "$body" > "$out"; printf 200; else printf '%s' "$body"; fi
`);
  chmodSync(join(bin, "curl"), 0o755);
  return { bin, counter, dir };
}
const imageDir = fileURLToPath(new URL("../../pool/image/", import.meta.url));
const runCred = (stub, env = {}) => spawnSync("bash", [join(imageDir, "cs-cred"), "github"], { encoding: "utf8", env: { PATH: `${stub.bin}:${process.env.PATH}`, HOME: stub.dir, CS_CRED_BASE: "http://host.docker.internal:7711/x", CS_CRED_TOKEN: "t", CS_RETRY_SLEEP_S: "0", CS_CRED_CACHE_DIR: stub.dir, ...env }, cwd: stub.dir });

test("#6290: cs-cred retries a refused connection and succeeds once the agent is back", { skip: POSIX }, () => {
  const stub = stubCurl(3);
  const r = runCred(stub);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "tok-123");
  assert.equal(readFileSync(stub.counter, "utf8").trim(), "4", "three refusals, then the answer");
});

test("#6290: cs-cred gives up after the bounded number of attempts (about 60 s at the defaults: 12 x 5 s)", { skip: POSIX }, () => {
  const stub = stubCurl(1000);
  const r = runCred(stub, { CS_RETRY_MAX: "5" });
  assert.notEqual(r.status, 0);
  assert.equal(readFileSync(stub.counter, "utf8").trim(), "5");
  assert.match(readFileSync(join(imageDir, "cs-cred"), "utf8"), /CS_RETRY_MAX:-12\}.*|CS_RETRY_SLEEP_S:-5/s);
});

test("#6290: cs-cred does not retry a non-connection failure", { skip: POSIX }, () => {
  const stub = stubCurl(1000, 22);
  const r = runCred(stub);
  assert.notEqual(r.status, 0);
  assert.equal(readFileSync(stub.counter, "utf8").trim(), "1");
});

test("#6290: cs-relay retries the relay POST with its body intact", { skip: POSIX }, () => {
  const dir = tmpDir("cs-relay-");
  const log = join(dir, "log"), bin = join(dir, "bin"); mkdirSync(bin);
  writeFileSync(join(dir, "n"), "0");
  writeFileSync(join(bin, "curl"), `#!/usr/bin/env bash
n=$(( $(cat "${dir}/n") + 1 )); echo $n > "${dir}/n"
data=""; url=""; while [ $# -gt 0 ]; do case "$1" in --data-binary) data="$2"; shift;; http*) url="$1";; esac; shift; done
echo "$n $url $data" >> "${log}"
[ "$n" -le 2 ] && exit 7
case "$url" in */rid1) printf '{"state":"done","rc":0,"stdout":"hello","stderr":""}';; *) printf '{"rid":"rid1"}';; esac
`);
  chmodSync(join(bin, "curl"), 0o755);
  const r = spawnSync("bash", [join(imageDir, "cs-relay"), "gh", "issue", "view", "1"], { encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, CS_RELAY_BASE: "http://host.docker.internal:7711/relay", CS_CRED_TOKEN: "t", CS_RETRY_SLEEP_S: "0" }, timeout: 15000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "hello");
  const posts = readFileSync(log, "utf8").split("\n").filter((l) => /relay /.test(l) && l.includes('{"argv"'));
  assert.equal(posts.length, 3, "two refusals, then the accepted request");
  assert.ok(posts.every((l) => l.includes('{"argv":["gh","issue","view","1"]}')), "the body is resent on every attempt");
});

// #6949: 2026-12-15, `pool upgrade` after a router restart told a busy agent already on the target to drain; it refused new lanes
// for ~30 min with 15 of 16 CPUs free, and nothing could lift the flag short of a forced restart (which kills lanes).
test("#6949: an upgrade to the version an agent already runs is a no-op: no drain, no hold, lanes still admitted", async () => {
  const T = versionOf();
  const f = routerFixture({ capacity: () => json(200, { cpus_free: 8, mem_free_gb: 16, active: 2, version: T.version, code: T.code, image: T.image }) });
  const r = await request(f.router.handle, "POST", "/agents/big/upgrade", "fd", { wait: true });
  assert.equal(r.status, 200); assert.equal(r.body.current, true);
  assert.ok(!f.lines().includes("POST /admin/update"), "the agent is not asked to update or drain");
  assert.equal((await f.router.launch(spec("fdrsbx-b1-3"))).status, 201, "a new lane is still placed on it");
  const behind = routerFixture({ capacity: () => json(200, { active: 2, version: "0.0.1", code: "old" }) });
  assert.equal((await request(behind.router.handle, "POST", "/agents/big/upgrade", "fd", { wait: true })).status, 202, "an agent that is behind still drains");
  assert.ok(behind.lines().includes("POST /admin/update"));
});

test("#6949: the agent itself ignores a same-version upgrade, and a pending drain can be cancelled without touching its lanes", async () => {
  const { agent, docker } = agentFixture();
  assert.equal((await agent.launch({ spec: spec("c1"), cpus: 1, mem_gb: 1 })).status, 201);
  const running = { version: agent.capacity().version, code: agent.capacity().code, image: agent.capacity().image };
  assert.ok(sameVersion(running, running));
  const same = await request(agent.handle, "POST", "/admin/update", "t", { wait: true, target: running });
  assert.deepEqual([same.status, same.body.current], [200, true]);
  assert.equal(agent.capacity().pending_upgrade, undefined, "no drain");
  const drain = await request(agent.handle, "POST", "/admin/update", "t", { wait: true, target: { ...running, version: "999.0.0" } });
  assert.equal(drain.body.pending, true);
  assert.equal((await agent.launch({ spec: spec("c2"), cpus: 1, mem_gb: 1 })).status, 503, "draining");
  const cancel = await request(agent.handle, "DELETE", "/admin/update", "t");
  assert.deepEqual([cancel.status, cancel.body.cancelled], [200, true]);
  assert.equal(agent.capacity().upgrading, "idle", "not restarted");
  assert.equal((await agent.launch({ spec: spec("c3"), cpus: 1, mem_gb: 1 })).status, 201, "admitting again");
  assert.equal(docker.runs.length, 2, "the first sandbox kept running; one new one started");
});

test("#6949: DELETE /agents/:name/upgrade lifts the router's admission hold", async () => {
  const T = versionOf(); // same version, other pool code: still behind, so the wait request drains
  let pending = false; // the fake agent keeps its drain flag like the real one (the router re-reads it from /capacity)
  const f = routerFixture({ capacity: () => json(200, { cpus_free: 8, mem_free_gb: 16, active: 2, version: T.version, code: "old", ...(pending ? { pending_upgrade: true } : {}) }),
    update: () => { pending = true; return json(202, { ok: true, pending: true, draining: 2 }); }, cancel: () => { pending = false; } });
  const w = await request(f.router.handle, "POST", "/agents/big/upgrade", "fd", { wait: true });
  assert.equal(w.status, 202);
  assert.notEqual((await f.router.launch(spec("fdrsbx-b1-1"))).status, 201, "held while the upgrade is pending");
  const c = await request(f.router.handle, "DELETE", "/agents/big/upgrade", "fd");
  assert.ok(c.status < 300);
  assert.equal((await f.router.launch(spec("fdrsbx-b1-2"))).status, 201, "admitted again after the cancel");
  assert.ok(f.lines().includes("DELETE /admin/update"), "the agent's drain flag is cleared too");
});
