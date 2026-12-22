// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgent, safeName } from "../pool/agent.mjs";
import { depcacheLines } from "../pool/cli.mjs";
import { createRouter } from "../pool/router.mjs";
import { httpTransport } from "../lean/sandbox-remote.mjs";
import { tmpDir } from "./_tmp.mjs";
// Windows hosts: these tests exercise POSIX-only behaviour (file modes, tmpfs, systemd units, sh/bash scripts, file-URL paths); Linux CI runs them.
const POSIX_ONLY = process.platform === "win32" && "POSIX-only behaviour";

function fakeDocker() {
  const containers = new Map();
  return {
    containers,
    runs: [],
    async run(args) { const name = args[args.indexOf("--name") + 1]; this.runs.push(args); containers.set(name, { running: true, exitCode: 0, startedAt: new Date().toISOString(), finishedAt: "" }); return "cid"; },
    async inspect(name) { return containers.get(name) ?? null; },
    async remove(name) { containers.delete(name); },
    kills: [],
    async kill(name, signal) { const c = containers.get(name); if (!c?.running) return false; this.kills.push([name, signal]); c.running = false; c.exitCode = 143; c.finishedAt = new Date().toISOString(); return true; },
    async listLabelled() { return [...containers.keys()]; },
    async wipe() {},
    workDirs: new Set(),
    async removeWorkDir(_vol, _image, dir) { this.workDirs.delete(dir); },
    async pruneWorkDirs(_vol, _image, keep) { for (const d of [...this.workDirs]) if (!keep.includes(d)) this.workDirs.delete(d); },
    volumes: new Set(),
    async listVolumes(prefix) { return [...this.volumes].filter((v) => v.startsWith(prefix)); },
    async removeVolume(v) { this.volumes.delete(v); },
  };
}

const quiet = { info() {}, warn() {}, error() {} };
const spec = (id, extra = {}) => ({ id, issue: 1, batch: "b1", repo: { slug: "o/r", url: "https://github.com/o/r.git", ref: "staging" }, env: { GH_TOKEN: "secret-value" }, command: ["forgedock", "run-issue", "1"], result_file: "/result/1.json", ...extra });

function agentFixture(opts = {}) {
  let t = 1_000_000;
  const docker = fakeDocker();
  const dir = tmpDir("cs-agent-");
  const agent = createAgent({ elastic_lanes: false, name: "a1", listen: { host: "127.0.0.1", port: 7711 }, router_url: "http://router:7710", state_dir: dir, allow_cpus: 4, allow_mem_gb: 8, lease_ttl_s: 600, token: "agent-token", ...opts }, { docker, now: () => t, log: quiet, live: opts.live ?? (() => ({ ok: true })), vm: () => ({ cpus: 64, mem_gb: 256, swap_gb: 0 }) });
  return { agent, docker, dir, advance: (ms) => { t += ms; } };
}

test("agent launch is idempotent and secrets never reach docker argv", async () => {
  const { agent, docker } = agentFixture();
  const a = await agent.launch({ spec: spec("fdrsbx-b1-1"), cpus: 2, mem_gb: 3 });
  const b = await agent.launch({ spec: spec("fdrsbx-b1-1"), cpus: 2, mem_gb: 3 });
  assert.equal(a.status, 201);
  assert.equal(b.status, 200);
  assert.equal(docker.runs.length, 1);
  assert.ok(!docker.runs[0].join(" ").includes("secret-value"));
  assert.ok(docker.runs[0].includes("--cpus") && docker.runs[0].includes("3072m"));
  assert.ok(docker.runs[0].includes("--init"), "lane containers run an init as PID 1 so dead children are reaped (zombies reached the pid limit)");
});

test("agent refuses past its reservation with 503", async () => {
  const { agent } = agentFixture();
  assert.equal((await agent.launch({ spec: spec("x1"), cpus: 2, mem_gb: 3 })).status, 201);
  assert.equal((await agent.launch({ spec: spec("x2"), cpus: 2, mem_gb: 3 })).status, 201);
  const third = await agent.launch({ spec: spec("x3"), cpus: 2, mem_gb: 3 });
  assert.equal(third.status, 503);
  assert.equal(third.retryAfter, 60);
});

test("reaper destroys sandboxes whose lease expired and removes orphan containers", async () => {
  const { agent, docker, advance } = agentFixture();
  await agent.launch({ spec: spec("old"), cpus: 1, mem_gb: 1 });
  docker.containers.set("cs-orphan", { running: true });
  advance(601_000);
  await agent.reap();
  assert.equal(docker.containers.size, 0);
  assert.deepEqual(Object.keys(agent.store.data.sandboxes), []);
});

test("exited container frees its reservation", async () => {
  const { agent, docker } = agentFixture();
  await agent.launch({ spec: spec("e1"), cpus: 4, mem_gb: 8 });
  assert.equal(agent.capacity().cpus_free, 0);
  docker.containers.set(safeName("e1"), { running: false, exitCode: 0, finishedAt: new Date().toISOString() });
  await agent.refresh(agent.store.data.sandboxes.e1);
  assert.equal(agent.capacity().cpus_free, 4);
});

function routerFixture(agentsCaps, repoExtra = {}) {
  let t = 5_000_000;
  const calls = [], bodies = [];
  const fetchFn = async (url, init) => {
    const u = new URL(url);
    const name = u.hostname;
    calls.push(`${init.method} ${name}${u.pathname}`);
    if (typeof init.body === "string") bodies.push({ path: u.pathname, body: JSON.parse(init.body) });
    const cap = agentsCaps[name];
    let status = 200, body = {}, extra = {};
    if (u.pathname === "/capacity") body = cap;
    else if (u.pathname === "/sandboxes" && init.method === "POST" && cap.building) { status = 503; body = { error: "lane image t building", code: "lane_tools.building" }; extra = { "retry-after": "300" }; }
    else if (u.pathname.endsWith("/usage")) body = { minutes: 4.2 };
    else if (u.pathname === "/sandboxes" && init.method === "POST") { const p = JSON.parse(init.body); body = { id: p.spec.id, state: "running", env_has_yaml: Boolean(p.spec.env?.CS_FORGE_YAML_B64) }; status = 201; }
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...extra } });
  };
  const dir = tmpDir("cs-router-");
  mkdirSync(join(dir, "cfg"));
  writeFileSync(join(dir, "cfg", "forge.yaml"), "project: {}\n");
  const router = createRouter({ state_dir: dir, lane: { cpus: 2, mem_gb: 3 }, enroll_token: "enroll", forgedock_token: "fd", abandon_after_s: 1800, repos: { "o/r": { forge_yaml: join(dir, "cfg", "forge.yaml"), ...repoExtra } } }, { fetchFn, now: () => t, log: quiet });
  for (const name of Object.keys(agentsCaps)) router.store.data.agents[name] = { url: `http://${name}:7711`, token: "t" };
  return { router, calls, bodies, advance: (ms) => { t += ms; } };
}

test("router places on the host with the most free CPU and injects forge.yaml", async () => {
  const { router } = routerFixture({ small: { cpus_free: 2, mem_free_gb: 4 }, big: { cpus_free: 8, mem_free_gb: 16 } });
  const r = await router.launch(spec("p1"));
  assert.equal(r.status, 201);
  assert.equal(r.body.agent, "big");
  assert.equal(r.body.env_has_yaml, true);
  assert.equal(router.store.data.sandboxes.p1.agent, "big");
});

test("router usage response names the agent that ran the sandbox (#4549)", async () => {
  const { router } = routerFixture({ big: { cpus_free: 8, mem_free_gb: 16 } });
  await router.launch(spec("p9"));
  let out = null;
  const res = { writeHead() {}, end(b) { out = JSON.parse(b); } };
  await router.handle({ method: "GET", url: "/sandboxes/p9/usage", headers: { authorization: "Bearer fd" }, socket: { remoteAddress: "x" } }, res);
  assert.deepEqual(out, { minutes: 4.2, agent: "big" });
});

test("router answers 503 with retry-after when no host fits", async () => {
  const { router } = routerFixture({ tiny: { cpus_free: 1, mem_free_gb: 2 } });
  const r = await router.launch(spec("p2"));
  assert.equal(r.status, 503);
  assert.ok(r.retryAfter > 0);
});

test("router passes an agent 503 (lane image building) as lane_tools.building with a short retry when every host is building (#6265)", async () => {
  const { router } = routerFixture({ legion: { cpus_free: 8, mem_free_gb: 16, building: true } });
  const r = await router.launch(spec("p10"));
  assert.equal(r.status, 503);
  assert.equal(r.body.code, "lane_tools.building");
  assert.equal(String(r.retryAfter), "30"); // #6265: every host building -> short retry, not the agent 300 s hint
});

test("router renews leases while polled and destroys abandoned sandboxes", async () => {
  const { router, calls, advance } = routerFixture({ big: { cpus_free: 8, mem_free_gb: 16 } });
  await router.launch(spec("p3"));
  await router.tick();
  assert.ok(calls.includes("POST big/sandboxes/p3/lease"));
  advance(1_801_000);
  await router.tick();
  assert.ok(calls.includes("DELETE big/sandboxes/p3"));
  assert.equal(router.store.data.sandboxes.p3, undefined);
});

test("enrollment needs the enroll token and issues a per-agent token", () => {
  const { router } = routerFixture({});
  assert.equal(router.enroll({ token: "wrong", name: "legion", url: "http://100.1.1.1:7711" }).status, 401);
  const ok = router.enroll({ token: "enroll", name: "Legion", url: "http://100.1.1.1:7711" });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.name, "legion");
  assert.match(ok.body.agent_token, /^[0-9a-f]{64}$/);
});

test("one-time install code works for bootstrap until expiry and enrolls exactly once", () => {
  const { router, advance } = routerFixture({});
  const { code } = router.issueCode();
  assert.equal(router.enroll({ token: code, name: "legion", url: "http://100.1.1.2:7711" }).status, 200);
  assert.equal(router.enroll({ token: code, name: "again", url: "http://100.1.1.3:7711" }).status, 401);
  const late = router.issueCode().code;
  advance(1_801_000);
  assert.equal(router.enroll({ token: late, name: "late", url: "http://100.1.1.4:7711" }).status, 401);
});

test("inherited object keys are never install codes, agents or sandboxes", async () => {
  const { router } = routerFixture({});
  const get = (url, auth) => new Promise((resolve) => {
    router.handle({ method: "GET", url, headers: auth ? { authorization: `Bearer ${auth}` } : {}, socket: {} },
      { writeHead(st) { this.s = st; }, setHeader() {}, end() { resolve(this.s); } });
  });
  for (const token of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
    assert.equal(router.enroll({ token, name: "evil", url: "http://100.1.1.9:7711" }).status, 401, token);
    assert.equal(await get(`/bootstrap/install.ps1?token=${token}`), 401, token);
  }
  assert.equal(Object.prototype.used, undefined);
  for (const name of ["constructor", "toString"]) assert.equal(await get(`/agents/${name}/usage`, "fd"), 404, name);
});

test("agent and router refuse inherited or unsafe sandbox ids (#4566)", async () => {
  const { agent } = agentFixture();
  for (const id of ["__proto__", "_x", "../x", ""]) {
    await assert.rejects(agent.launch({ spec: spec(id), cpus: 1, mem_gb: 1 }), (e) => e.status === 400, id);
  }
  assert.equal(Object.prototype.lease, undefined);
  const get = (url) => new Promise((resolve) => {
    agent.handle({ method: "GET", url, headers: { authorization: "Bearer agent-token" }, socket: {} }, { writeHead(st) { this.s = st; }, setHeader() {}, end() { resolve(this.s); } });
  });
  for (const id of ["constructor", "toString"]) assert.equal(await get(`/sandboxes/${id}`), 404, id);
  const { router } = routerFixture({});
  assert.equal((await router.launch(spec("__proto__"))).status, 400);
});

test("sandbox gets a per-sandbox credential relay, never the router or agent token", async () => {
  const { agent, docker } = agentFixture();
  await agent.launch({ spec: spec("c1"), cpus: 1, mem_gb: 1 });
  const args = docker.runs[0];
  assert.ok(args.includes("host.docker.internal:host-gateway"));
  const rec = agent.store.data.sandboxes.c1;
  assert.match(rec.credToken, /^[0-9a-f]{48}$/);
  assert.notEqual(rec.credToken, "agent-token");
});

test("docker sandbox: private daemon sidecar, lane in its netns, shared /work, split reservation, full teardown", async () => {
  const { agent, docker } = agentFixture();
  await agent.launch({ spec: spec("d1", { docker: true }), cpus: 3, mem_gb: 5 });
  const [dind, lane] = docker.runs;
  assert.ok(dind.includes("--privileged") && dind.join(" ").includes("--host=tcp://127.0.0.1:2375") && dind.join(" ").includes("--tls=false"));
  assert.ok(!dind.join(" ").includes("0.0.0.0"));
  // #5738: the daemon resolves /work bind sources to the same work dir the lane's /work points at.
  assert.equal(dind.at(-1), "/cache/work/d1");
  assert.ok(dind.join(" ").includes('ln -sfn "$1" /work') && dind.join(" ").includes("exec dind dockerd"));
  assert.ok(dind.includes("cs-cache-o-r:/cache") && lane.includes("cs-cache-o-r:/cache"));
  assert.ok(![...dind, ...lane].some((a) => String(a).includes("cs-work-")));
  assert.deepEqual(lane.slice(lane.indexOf("--network"), lane.indexOf("--network") + 2), ["--network", "container:cs-d1-dind"]);
  assert.equal(lane[lane.indexOf("--cpus") + 1], "2");
  assert.equal(dind[dind.indexOf("--cpus") + 1], "1");
  assert.ok(!lane.join(" ").includes("/var/run/docker.sock") && !dind.join(" ").includes("/var/run/docker.sock"));
  await agent.destroy("d1", "test");
  assert.equal(docker.containers.size, 0);
  assert.equal(docker.volumes.size, 0);
});

test("#5696 lane worktree and depcache share one mount: work dir lives under the /cache volume", async () => {
  const { agent, docker } = agentFixture();
  await agent.launch({ spec: spec("w1"), cpus: 1, mem_gb: 1 });
  const lane = docker.runs[0];
  const mounts = lane.filter((a, i) => lane[i - 1] === "-v" && /:\/(cache|work)$/.test(a));
  assert.deepEqual(mounts, ["cs-cache-o-r:/cache"]); // no separate /work mount, so hardlinks from /cache/forge-depcache never cross devices
});

test("#5696 teardown and the orphan sweep remove work dirs: no /cache/work growth over 20 launches", async () => {
  const { agent, docker } = agentFixture();
  for (let i = 0; i < 20; i++) {
    await agent.launch({ spec: spec(`g${i}`, i % 2 ? { docker: true } : {}), cpus: 1, mem_gb: 1 });
    const rec = agent.store.data.sandboxes[`g${i}`];
    assert.equal(rec.workDir, `/cache/work/g${i}`);
    docker.workDirs.add(rec.workDir); // what the entrypoint creates
    await agent.destroy(`g${i}`, "test");
  }
  assert.equal(docker.workDirs.size, 0);
  await agent.launch({ spec: spec("live"), cpus: 1, mem_gb: 1 });
  docker.workDirs.add("/cache/work/live").add("/cache/work/stray");
  docker.volumes.add("cs-cache-o-r");
  await agent.reap();
  assert.deepEqual([...docker.workDirs], ["/cache/work/live"]);
});

test("router reserves lane + daemon capacity for docker-enabled repos", async () => {
  const sent = [];
  const caps = { small: { cpus_free: 2, mem_free_gb: 4 }, big: { cpus_free: 3, mem_free_gb: 5 } };
  const fetchFn = async (url, init) => {
    const u = new URL(url);
    if (u.pathname === "/capacity") return new Response(JSON.stringify(caps[u.hostname]), { status: 200 });
    sent.push({ host: u.hostname, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ state: "running" }), { status: 201 });
  };
  const router = createRouter({ state_dir: tmpDir("cs-rd-"), lane: { cpus: 2, mem_gb: 3 }, repos: { "o/r": { docker: true } }, enroll_token: "e", forgedock_token: "f" }, { fetchFn, log: quiet });
  for (const n of Object.keys(caps)) router.store.data.agents[n] = { url: `http://${n}:7711`, token: "t" };
  const r = await router.launch(spec("dk1"));
  assert.equal(r.body.agent, "big");
  assert.equal(sent[0].body.cpus, 3);
  assert.equal(sent[0].body.mem_gb, 5);
  assert.equal(sent[0].body.spec.docker, true);
});

test("bootstrap script passes lane sizing to the installer only when given", async () => {
  const { router } = routerFixture({});
  const { code } = router.issueCode();
  const run = async (q) => { let body = ""; const res = { writeHead() {}, end(b) { body = b; } };
    await router.handle({ method: "GET", url: `/bootstrap/install.ps1?token=${code}${q}`, headers: {}, socket: {} }, res); return body; };
  assert.match(await run("&cpus=14&mem=22"), /-BundlePath \(Join-Path \$tmp 'bundle\.tar\.gz'\) -AllowCpus 14 -AllowMemGb 22/);
  const plain = await run("");
  assert.ok(!plain.includes("-AllowCpus") && !plain.includes("${sizing}"));
});

// The resize path rewrites the Windows-side .wslconfig on a WSL kernel; this test covers the plain-Linux branch.
const onWsl = (() => { try { return /microsoft/i.test(readFileSync("/proc/sys/kernel/osrelease", "utf8")); } catch { return false; } })();

test("resize updates the lane allowance (non-WSL host) and refuses while sandboxes run", { skip: onWsl && "WSL kernel: resize edits .wslconfig" }, async () => {
  const { agent } = agentFixture();
  await agent.launch({ spec: spec("busy"), cpus: 1, mem_gb: 1 });
  const h = (body) => new Promise((resolve) => {
    const req = { method: "POST", url: "/admin/resize", headers: { authorization: "Bearer agent-token" }, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); } };
    agent.handle(req, { writeHead(s) { this.s = s; }, end(b) { resolve({ status: this.s, body: JSON.parse(b) }); } });
  });
  assert.equal((await h({ cpus: 8, mem_gb: 12 })).status, 409);
  const drain = await h({ cpus: 6, mem_gb: 10, drain: true });
  assert.equal(drain.status, 202);
  assert.equal(agent.capacity().paused, true);
  assert.equal((await agent.launch({ spec: spec("new"), cpus: 1, mem_gb: 1 })).status, 503);
  await agent.destroy("busy", "test");
  await agent.reap();
  assert.equal(agent.capacity().cpus_total, 6);
  assert.equal(agent.capacity().paused, false);
  const ok = await h({ cpus: 8, mem_gb: 12 });
  assert.equal(ok.status, 202);
  assert.equal(agent.capacity().cpus_total, 8);
  assert.equal(agent.capacity().mem_total_gb, 12);
  assert.equal((await h({ cpus: 8, mem_gb: 12, vm_mem_gb: 10 })).status, 400);
});

test("usage sampling tracks peak and average against the reservation", async () => {
  const { agent, docker } = agentFixture();
  await agent.launch({ spec: spec("u1", { docker: true }), cpus: 3, mem_gb: 5 });
  let n = 0;
  docker.stats = async () => { n++; return { "cs-u1": { cpu: n === 1 ? 0.5 : 1.5, mem_gb: 1 }, "cs-u1-dind": { cpu: 0.1, mem_gb: 0.5 } }; };
  await agent.reap(); await agent.reap();
  const u = agent.capacity().usage["1"];
  assert.equal(u.cpu_peak, 1.6); assert.equal(u.cpu_avg, 1.1); assert.equal(u.mem_peak_gb, 1.5);
  assert.deepEqual(u.reserved, { cpus: 3, mem_gb: 5 });
});

test("finished sandboxes keep their usage in the history", async () => {
  const { agent, docker, dir } = agentFixture();
  await agent.launch({ spec: spec("h1"), cpus: 2, mem_gb: 3 });
  docker.stats = async () => ({ "cs-h1": { cpu: 1.2, mem_gb: 2.4 } });
  await agent.reap();
  await agent.destroy("h1", "test");
  const rows = (await import("node:fs")).readFileSync(join(dir, "usage-history.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].cpu_peak, 1.2);
  assert.equal(rows[0].mem_peak_gb, 2.4);
});

test("burst model: small reservation for placement, larger hard cap per container", async () => {
  const { agent, docker } = agentFixture();
  const limit = { lane_cpus: 3, lane_mem_gb: 4, dind_cpus: 1, dind_mem_gb: 2 };
  for (let i = 0; i < 4; i++) assert.equal((await agent.launch({ spec: spec(`b${i}`), cpus: 1, mem_gb: 2, limit })).status, 201);
  assert.equal(agent.capacity().cpus_free, 0); // 4 lanes of 1 CPU reservation fill allow_cpus 4
  const lane = docker.runs[0];
  assert.equal(lane[lane.indexOf("--cpus") + 1], "3");
  assert.equal(lane[lane.indexOf("--memory") + 1], "4096m");
  await agent.launch({ spec: spec("bd", { docker: true }), cpus: 0, mem_gb: 0, limit });
  const [dind, dlane] = docker.runs.slice(-2);
  assert.equal(dind[dind.indexOf("--memory") + 1], "2048m");
  assert.equal(dlane[dlane.indexOf("--cpus") + 1], "3");
});

test("live headroom refuses a launch even with reservation room", async () => {
  const { agent } = agentFixture({ live: () => ({ ok: false, reason: "only 1 GB available" }) });
  const r = await agent.launch({ spec: spec("x"), cpus: 1, mem_gb: 1 });
  assert.equal(r.status, 503);
  assert.match(r.body.error, /host busy/);
});

test("router sends burst limits when configured and reserves only the small slice", async () => {
  const sent = [];
  const fetchFn = async (url, init) => {
    const u = new URL(url);
    if (u.pathname === "/capacity") return new Response(JSON.stringify({ cpus_free: 10, mem_free_gb: 20 }), { status: 200 });
    sent.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ state: "running" }), { status: 201 });
  };
  const router = createRouter({ state_dir: tmpDir("cs-rb-"), lane: { cpus: 0.5, mem_gb: 1, limit: { cpus: 4, mem_gb: 4 } }, dind: { cpus: 0.25, mem_gb: 0.5, limit: { cpus: 2, mem_gb: 3 } }, repos: { "o/d": { docker: true } }, enroll_token: "e", forgedock_token: "f" }, { fetchFn, log: quiet });
  router.store.data.agents.a = { url: "http://a:7711", token: "t" };
  await router.launch(spec("plain"));
  await router.launch(spec("dock", { repo: { slug: "o/d", url: "", ref: null } }));
  assert.deepEqual([sent[0].cpus, sent[0].mem_gb, sent[0].limit], [0.5, 1, { lane_cpus: 4, lane_mem_gb: 4, lane_swap_gb: 0 }]);
  assert.deepEqual([sent[1].cpus, sent[1].mem_gb], [0.75, 1.5]);
  assert.deepEqual(sent[1].limit, { lane_cpus: 4, lane_mem_gb: 4, lane_swap_gb: 0, dind_cpus: 2, dind_mem_gb: 3, dind_swap_gb: 0 });
});

test("a teardown that fails and is retried records usage once", async () => {
  const { agent, docker, dir } = agentFixture();
  await agent.launch({ spec: spec("dup"), cpus: 1, mem_gb: 1 });
  docker.stats = async () => ({ "cs-dup": { cpu: 0.5, mem_gb: 0.5 } });
  await agent.reap();
  const realRemove = docker.remove.bind(docker); let fail = true;
  docker.remove = async (n) => { if (fail) { fail = false; throw new Error("busy"); } return realRemove(n); };
  await assert.rejects(agent.destroy("dup", "t1"));
  await agent.destroy("dup", "t2");
  const lines = (await import("node:fs")).readFileSync(join(dir, "usage-history.jsonl"), "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
});

// The fake gh is a #!/bin/sh script, which win32 cannot spawn directly; the router hosts that relay run Linux.
test("credential relay hands out access tokens only; no refresh token leaves the router host", { skip: process.platform === "win32" && "fake gh is a #!/bin/sh script (not spawnable on win32)" }, async () => {
  const dir = tmpDir("cs-cred-");
  const cfgDir = join(dir, ".claude");
  mkdirSync(cfgDir);
  writeFileSync(join(cfgDir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "access-xyz", refreshToken: "refresh-SECRET", expiresAt: Date.now() + 3 * 3600000 } }));
  const ghBin = join(dir, "gh");
  writeFileSync(ghBin, "#!/bin/sh\necho ghs_short_lived\n", { mode: 0o755 });
  const r = createRouter({ state_dir: dir, enroll_token: "enroll", forgedock_token: "fd", gh_bin: ghBin, claude_config_dirs: [cfgDir] }, { fetchFn: async () => new Response("{}"), log: quiet });
  r.store.data.agents.a1 = { url: "http://a1:7711", token: "agent-secret" };
  const get = (path) => new Promise((resolve) => {
    r.handle({ method: "GET", url: path, headers: { authorization: "Bearer agent-secret" }, socket: {} }, { writeHead(s) { this.s = s; }, setHeader() {}, end(b) { resolve({ status: this.s, text: String(b) }); } });
  });
  const claude = await get("/agent/creds/claude");
  const github = await get("/agent/creds/github");
  assert.equal(claude.status, 200);
  assert.equal(JSON.parse(claude.text).token, "access-xyz");
  assert.equal(github.status, 200);
  assert.equal(JSON.parse(github.text).token, "ghs_short_lived");
  assert.doesNotMatch(claude.text + github.text, /refresh/i);
});

const installDir = fileURLToPath(new URL("../../pool/install/", import.meta.url)).replace(/\\/g, "/"); // C:/... on win32, which bash accepts
const linuxInstaller = `${installDir}install-agent-linux.sh`;

test("linux installer scripts parse and install the systemd unit without WSL", { skip: POSIX_ONLY }, () => {
  // #5883: the Linux uninstaller and the macOS install/uninstall pair ship beside the Linux installer and must parse too.
  for (const f of ["install-agent-linux.sh", "install-agent.sh", "uninstall-agent-linux.sh", "install-agent-macos.sh", "uninstall-agent-macos.sh"]) assert.equal(spawnSync("bash", ["-n", `${installDir}${f}`]).status, 0, f);
  assert.ok(!/wsl/i.test(readFileSync(linuxInstaller, "utf8")));
  assert.match(readFileSync(`${installDir}install-agent.sh`, "utf8"), /computeshare-agent\.service/);
  assert.match(readFileSync(`${installDir}uninstall-agent-linux.sh`, "utf8"), /computeshare-agent\.service/);
});

test("linux installer --dry-run resolves settings and redacts the token", { skip: POSIX_ONLY }, () => {
  const r = spawnSync("bash", [linuxInstaller, "--dry-run", "--router", "http://100.1.1.1:7710", "--token", "sekret", "--name", "box", "--cpus", "6", "--mem", "9", "--port", "7712"],
    { encoding: "utf8", env: { ...process.env, AGENT_URL: "http://100.2.2.2:7712" } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /router=http:\/\/100\.1\.1\.1:7710 name=box url=http:\/\/100\.2\.2\.2:7712 port=7712 cpus=6 mem_gb=9/);
  assert.ok(!r.stdout.includes("sekret"));
});

test("linux installer requires a router and token", () => {
  const env = { ...process.env }; delete env.ROUTER_URL; delete env.ENROLL_TOKEN;
  assert.notEqual(spawnSync("bash", [linuxInstaller, "--dry-run"], { env }).status, 0);
});

test("router /status exposes agent liveness: paused and unreachable agents are not online (#4547)", async () => {
  const { router } = routerFixture({ up: { cpus_free: 4, mem_free_gb: 8 }, asleep: { cpus_free: 4, mem_free_gb: 8, paused: true } });
  const s = await router.status();
  assert.equal(s.total, 2);
  assert.equal(s.online, 1);
  assert.deepEqual(s.agents.map((a) => [a.name, a.ok, a.paused]), [["up", true, false], ["asleep", true, true]]);
});

test("lane image version equals the dispatcher version (#4545)", async () => {
  const { laneImageTag, laneBuildArgs, versionOf, repoRoot } = await import("../pool/version.mjs");
  const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
  assert.equal(versionOf().version, pkg.version);
  assert.equal(laneImageTag(pkg.version), `forgedock-lane:${pkg.version}`);
  assert.deepEqual(laneBuildArgs(pkg.version), { FORGEDOCK_VERSION: pkg.version });
  const df = readFileSync(join(repoRoot, "pool", "image", "Dockerfile"), "utf8");
  assert.match(df, /^ARG FORGEDOCK_VERSION$/m, "no separate version pin in the Dockerfile");
  const dir = tmpDir("lane-image-");
  const docker = { ...fakeDocker(), builds: [], async hasImage() { return false; }, async build(d, tag, args) { this.builds.push({ tag, args }); } };
  const agent = createAgent({ state_dir: dir, allow_cpus: 2, allow_mem_gb: 4, router_url: "http://x" }, { docker, log: quiet, vm: () => ({ cpus: 64, mem_gb: 256, swap_gb: 0 }) });
  await agent.ensureImage();
  assert.deepEqual(docker.builds, [{ tag: `forgedock-lane:${pkg.version}`, args: { FORGEDOCK_VERSION: pkg.version, FORGEDOCK_RECIPE: versionOf().image } }]);
});

test("forgedock update upgrades pool agents only when a router is configured (#4545)", async () => {
  const { upgradeAgentsAfterUpdate } = await import("../pool/version.mjs");
  const dir = tmpDir("upd-hook-");
  const configPath = join(dir, "router.json");
  const calls = [];
  const runPoolCli = async (argv) => { calls.push(argv); };
  assert.equal(await upgradeAgentsAfterUpdate({ configPath, runPoolCli }), "skipped");
  assert.equal(calls.length, 0);
  writeFileSync(configPath, "{}");
  const ensureRouterFresh = async () => ({ ok: true });
  assert.equal(await upgradeAgentsAfterUpdate({ configPath, runPoolCli, ensureRouterFresh }), "upgraded");
  assert.deepEqual(calls, [["upgrade", "--config", configPath]]);
  const warns = [];
  assert.equal(await upgradeAgentsAfterUpdate({ configPath, runPoolCli: async () => { throw new Error("boom"); }, warn: (m) => warns.push(m), ensureRouterFresh }), "failed");
  assert.match(warns[0], /boom/);
});

test("router logs rejected requests and tags the hop that answered 401 (#5053)", async () => {
  const warns = [];
  let t = 5_000_000;
  const fetchFn = async (url, init) => {
    const u = new URL(url);
    if (u.pathname === "/capacity") return new Response(JSON.stringify({ cpus_free: 8, mem_free_gb: 16 }), { status: 200 });
    if (u.pathname === "/sandboxes" && init.method === "POST") return new Response(JSON.stringify({ id: "s1", state: "running" }), { status: 201 });
    return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }); // the agent refuses the router
  };
  const router = createRouter({ state_dir: tmpDir("cs-401-"), lane: { cpus: 2, mem_gb: 3 }, enroll_token: "e", forgedock_token: "fd" }, { fetchFn, now: () => t, log: { ...quiet, warn: (m) => warns.push(m) } });
  router.store.data.agents.a1 = { url: "http://a1:7711", token: "t" };
  await router.launch(spec("s1"));
  const get = (url, auth) => new Promise((resolve) => {
    let status = 0;
    router.handle({ method: "GET", url, headers: auth ? { authorization: `Bearer ${auth}` } : {}, socket: {} },
      { writeHead(st) { status = st; }, end(b) { resolve({ status, body: b ? JSON.parse(b) : null }); } });
  });
  const bad = await get("/sandboxes/s1?token=secret", "wrong");
  assert.equal(bad.status, 401);
  assert.equal(bad.body.hop, "router");
  assert.match(bad.body.reason, /^router auth/);
  assert.ok(warns.some((m) => m.includes("GET /sandboxes/s1 -> 401 sandbox=s1")) && !warns.join().includes("secret"));
  const viaAgent = await get("/sandboxes/s1", "fd");
  assert.equal(viaAgent.status, 401);
  assert.deepEqual([viaAgent.body.hop, viaAgent.body.agent], ["agent", "a1"]);
  assert.match(viaAgent.body.reason, /^agent auth/);
});

// #5165: the router picks the Claude login with the lowest tokenbaton usage, not the longest validity.
function usageRouter(accounts, { usage = true, ceiling } = {}) {
  const dir = tmpDir("cs-usage-"), src = join(dir, "tokenbaton"), dirs = [], logs = { info: [], warn: [] };
  if (usage) mkdirSync(src);
  for (const [n, a] of Object.entries(accounts)) {
    const d = join(dir, `.claude-${n}`); mkdirSync(d); dirs.push(d);
    writeFileSync(join(d, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: `tok-${n}`, refreshToken: "refresh-SECRET", expiresAt: Date.now() + a.validH * 3600000 } }));
    if (usage && a.live) writeFileSync(join(src, `live.${n}`), a.live);
    if (usage && a.used !== undefined) writeFileSync(join(src, `used.${n}`), `${a.used}\n`); // #5236: tokenbaton's polled figure
  }
  const log = { info: (m) => logs.info.push(String(m)), warn: (m) => logs.warn.push(String(m)), error() {} };
  const r = createRouter({ state_dir: dir, enroll_token: "enroll", forgedock_token: "fd", claude_config_dirs: dirs, usage_source: src, ...(ceiling ? { usage_ceiling_pct: ceiling } : {}) }, { fetchFn: async () => new Response("{}"), log });
  r.store.data.agents.a1 = { url: "http://a1:7711", token: "agent-secret" };
  const get = () => new Promise((resolve) => {
    r.handle({ method: "GET", url: "/agent/creds/claude", headers: { authorization: "Bearer agent-secret" }, socket: {} }, { writeHead(s, h) { this.s = s; this.h = h ?? {}; }, setHeader(k, v) { (this.h ??= {})[k.toLowerCase()] = v; }, end(b) { resolve({ status: this.s, headers: this.h ?? {}, body: JSON.parse(String(b)) }); } });
  });
  const post = (body, token = "agent-secret") => new Promise((resolve) => { // #5205
    r.handle(jsonReq("POST", "/agent/creds/claude/limited", { authorization: `Bearer ${token}` }, body), { writeHead(s, h) { this.s = s; this.h = h ?? {}; }, setHeader() {}, end(b) { resolve({ status: this.s, body: JSON.parse(String(b)) }); } });
  });
  return { get, post, logs };
}
const inS = (s) => Math.floor((Date.now() + s * 1000) / 1000);
/** A fake request carrying a JSON body (readJson iterates the request). */
function jsonReq(method, url, headers, body) {
  const buf = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  return { method, url, headers, socket: {}, async *[Symbol.asyncIterator]() { yield* buf; } };
}

test("router hands out the lowest-usage Claude login, not the longest-valid one (#5165)", async () => {
  const { get, logs } = usageRouter({ 1: { validH: 6, live: `97 ${inS(3600)} 40 ${inS(86400)} 0` }, 2: { validH: 2, live: `20 ${inS(3600)} 10 ${inS(86400)} 0` } });
  const r = await get();
  assert.equal(r.status, 200);
  assert.equal(r.body.token, "tok-2");
  const sel = logs.info.find((m) => /claude login selected/.test(m));
  assert.match(sel, /account=2 usage=20%/);
  assert.ok(!logs.info.concat(logs.warn).join("\n").includes("tok-"), "the token is never logged");
});

test("router answers a typed 429 with the earliest reset when every Claude login is at the usage ceiling (#5165)", async () => {
  const early = inS(1800), late = inS(7200);
  const { get } = usageRouter({ 1: { validH: 6, live: `97 ${late} 40 ${inS(86400)} 0` }, 2: { validH: 2, live: `95 ${early} 10 ${inS(86400)} 0` } });
  const r = await get();
  assert.equal(r.status, 429);
  assert.equal(r.body.code, "rate_limited");
  assert.equal(r.body.reset_at, new Date(early * 1000).toISOString());
  assert.match(r.body.reason, /^usage limit hit; resets at /);
  assert.ok(Number(r.headers["retry-after"]) > 0);
  assert.ok(!JSON.stringify(r.body).includes("tok-"));
});

test("router without a usage source falls back to the longest-valid Claude login and warns (#5165)", async () => {
  const { get, logs } = usageRouter({ 1: { validH: 6 }, 2: { validH: 2 } }, { usage: false });
  const r = await get();
  assert.equal(r.status, 200);
  assert.equal(r.body.token, "tok-1");
  assert.ok(logs.warn.some((m) => /no usage source/.test(m)));
});

test("equal Claude login usage is broken by validity; a passed reset is unknown, ranked after a fresh sample (#5205); a custom ceiling applies (#5165)", async () => {
  const tie = usageRouter({ 1: { validH: 2, live: `30 ${inS(3600)} 0 ${inS(86400)} 0` }, 2: { validH: 5, live: `30 ${inS(3600)} 0 ${inS(86400)} 0` } });
  assert.equal((await tie.get()).body.token, "tok-2");
  const reset = usageRouter({ 1: { validH: 2, live: `99 ${inS(-60)} 0 ${inS(86400)} 0` }, 2: { validH: 5, live: `50 ${inS(3600)} 0 ${inS(86400)} 0` } });
  assert.equal((await reset.get()).body.token, "tok-2", "#5205: a stale 99% is unknown, not 0%: the fresh 50% ranks first");
  const ceil = usageRouter({ 1: { validH: 2, live: `60 ${inS(3600)} 0 ${inS(86400)} 0` } }, { ceiling: 50 });
  assert.equal((await ceil.get()).status, 429);
  const weekly = usageRouter({ 1: { validH: 2, live: `10 ${inS(3600)} 100 ${inS(86400)} 0` }, 2: { validH: 5, live: `80 ${inS(3600)} 0 ${inS(86400)} 0` } });
  assert.equal((await weekly.get()).body.token, "tok-2");
});

test("agent passes a router usage-limit 429 for Claude credentials through to the sandbox (#5165)", async () => {
  const { agent } = agentFixture();
  await agent.launch({ spec: spec("cr1"), cpus: 2, mem_gb: 3 });
  const rec = Object.values(agent.store.data.sandboxes ?? {}).find((x) => x.id === "cr1") ?? agent.store.data.sandboxes?.cr1;
  const reason = "usage limit hit; resets at 2026-11-07T12:00:00.000Z";
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ error: "usage limit", code: "rate_limited", reason, reset_at: "2026-11-07T12:00:00.000Z" }), { status: 429, headers: { "retry-after": "120" } });
  try {
    const r = await new Promise((resolve) => {
      agent.handle({ method: "GET", url: "/sandboxes/cr1/creds/claude", headers: { authorization: `Bearer ${rec.credToken}` }, socket: {} }, { writeHead(s, h) { this.s = s; this.h = h ?? {}; }, setHeader() {}, end(b) { resolve({ status: this.s, headers: this.h, body: JSON.parse(String(b)) }); } });
    });
    assert.equal(r.status, 429);
    assert.equal(r.body.reason, reason);
    assert.equal(r.headers["retry-after"], "120");
  } finally { globalThis.fetch = realFetch; }
});

test("#5205 router: a fresh 47% account ranks over a stale 99% one whose reset passed; a stale-only pool still hands it out as unknown", async () => {
  const { get, logs } = usageRouter({ 1: { validH: 8, live: `99 ${inS(-600)} 50 ${inS(86400)} 0` }, 4: { validH: 2, live: `47 ${inS(3600)} 10 ${inS(86400)} 0` } });
  const r = await get();
  assert.equal(r.body.token, "tok-4");
  assert.equal(r.body.account, 4);
  assert.match(logs.info.find((m) => /claude login selected/.test(m)), /account=4 usage=47%/);
  const only = usageRouter({ 1: { validH: 8, live: `99 ${inS(-600)} 50 ${inS(86400)} 0` } });
  const o = await only.get();
  assert.equal(o.status, 200);
  assert.match(only.logs.info.find((m) => /claude login selected/.test(m)), /account=1 usage=unknown% \(stale\)/);
});

test("#5236 router: weekly-exhausted account with an old-updated 5h sample is excluded; old samples rank after fresh ones", async () => {
  const old = inS(-3 * 3600); // updated 3h ago, reset still in the future
  const r = usageRouter({
    1: { validH: 9, live: `0 ${inS(3600)} 100 ${inS(86400)} ${old}` }, // weekly 100: never handed out
    2: { validH: 8, live: `0 ${inS(3600)} 10 ${inS(86400)} ${old}` }, // "0%" from a days-old sample: unknown
    3: { validH: 2, live: `60 ${inS(3600)} 10 ${inS(86400)} ${inS(-60)}` },
  });
  const a = await r.get();
  assert.equal(a.body.account, 3, "the fresh 60% ranks before the old 0%, and 1 is excluded");
  const only = usageRouter({ 1: { validH: 9, live: `0 ${inS(3600)} 100 ${inS(86400)} ${old}` } });
  const o = await only.get();
  assert.equal(o.status, 429, "the weekly-exhausted account is the only one: typed 429 with its weekly reset");
  assert.match(o.body.reset_at, /^\d{4}-/);
});

test("#5236 router: a newer polled used.N figure blocks an account whose live sample looks fine", async () => {
  const fresh = inS(-60);
  const r = usageRouter({
    1: { validH: 9, live: `10 ${inS(3600)} 10 ${inS(86400)} ${fresh}`, used: 100 },
    2: { validH: 2, live: `50 ${inS(3600)} 10 ${inS(86400)} ${fresh}` },
  });
  assert.equal((await r.get()).body.account, 2, "polled 100% (newer than the sample) excludes account 1");
});

test("router: used.N is aged by its own fetch time, not its mtime (tokenbaton stamps the next due fetch, often in the future)", async () => {
  // Live 2026-12-14: account 5's 5-hour window had reset, but a pre-reset polled 100% with a future mtime kept it "full" until
  // its weekly reset, so the router refused every sandbox until another account's weekly reset.
  const r = usageRouter({
    5: { validH: 9, live: `99 ${inS(-600)} 8 ${inS(6 * 86400)} ${inS(-5 * 3600)}`, used: `100 ${inS(-1200)}` },
    2: { validH: 9, live: `0 ${inS(3600)} 100 ${inS(86400)} ${inS(-60)}` },
  });
  const a = await r.get();
  assert.equal(a.status, 200); assert.equal(a.body.account, 5, "the pre-reset polled figure is ignored; 2 is weekly-capped");
});

test("router: the most headroom on both windows wins; full only by the polled figure is re-checked in minutes, not at the weekly reset", async () => {
  const both = usageRouter({ 1: { validH: 9, live: `5 ${inS(3600)} 90 ${inS(86400)} ${inS(-60)}` }, 2: { validH: 2, live: `40 ${inS(3600)} 20 ${inS(86400)} ${inS(-60)}` } });
  assert.equal((await both.get()).body.account, 2);
  const polled = usageRouter({ 1: { validH: 9, live: `10 ${inS(3600)} 8 ${inS(6 * 86400)} ${inS(-60)}`, used: `100 ${inS(-30)}` } });
  const p = await polled.get();
  assert.equal(p.status, 429);
  assert.ok(Date.parse(p.body.reset_at) < Date.now() + 3600000, `re-checked soon, not days away: ${p.body.reset_at}`);
});

test("#5205 router: a reported-limited account is skipped until its reset; all limited -> 429 with the earliest reset", async () => {
  const late = inS(7200), early = inS(1800);
  const { get, post, logs } = usageRouter({ 1: { validH: 6, live: `20 ${inS(3600)} 0 ${inS(86400)} 0` }, 2: { validH: 6, live: `40 ${inS(3600)} 0 ${inS(86400)} 0` }, 3: { validH: 6, live: `97 ${late} 0 ${inS(86400)} 0` } });
  assert.equal((await get()).body.token, "tok-1");
  assert.equal((await post({ reset_at: inS(3600), account: 1 }, "wrong")).status, 401);
  const m = await post({ reset_at: inS(3600), account: 1 });
  assert.equal(m.status, 200);
  assert.equal(m.body.account, 1);
  assert.ok(logs.info.some((l) => /claude login limited: account=1 agent=a1/.test(l)));
  assert.equal((await get()).body.token, "tok-2", "the limited account is excluded");
  await post({ reset_at: early, account: 2 });
  const r = await get();
  assert.equal(r.status, 429);
  assert.equal(r.body.code, "rate_limited");
  assert.equal(r.body.reset_at, new Date(early * 1000).toISOString(), "the earliest reset includes limited untils");
  assert.ok(!logs.info.concat(logs.warn).join("\n").includes("tok-"), "the token is never logged");
});

test("#5267 router: reset_at is clamped to 7 days; the reported account (not the agent's last) is limited; a missing or foreign account is refused", async () => {
  const { get, post } = usageRouter({ 1: { validH: 6, live: `20 ${inS(3600)} 0 ${inS(86400)} 0` }, 2: { validH: 6, live: `40 ${inS(3600)} 0 ${inS(86400)} 0` } });
  assert.equal((await get()).body.account, 1);
  assert.equal((await post({ reset_at: inS(3600) })).status, 400, "no account in the report");
  assert.equal((await post({ reset_at: inS(3600), account: 2 })).status, 404, "account 2 was never handed to this agent");
  const far = await post({ reset_at: inS(365 * 86400), account: 1 });
  assert.equal(far.status, 200);
  assert.ok(Date.parse(far.body.until) <= Date.now() + 7 * 86400000 + 60000, "clamped to now+7d");
  assert.ok(Date.parse(far.body.until) > Date.now() + 6 * 86400000, "still a long exclusion");
  assert.equal((await get()).body.account, 2, "account 1 is excluded");
  const other = await post({ reset_at: inS(60), account: 1 }); // sandbox B reports account 1 although the agent last got 2
  assert.equal(other.body.account, 1, "attributed to the reported account, not the last handed");
});

test("#5205 router: a limited report with no reset excludes the account for an hour", async () => {
  const { get, post } = usageRouter({ 1: { validH: 6, live: `20 ${inS(3600)} 0 ${inS(86400)} 0` } });
  assert.equal((await post({ account: 1 })).status, 404, "no account handed to this agent yet");
  await get();
  const m = await post({ reset_at: null, account: 1 });
  assert.ok(Math.abs(Date.parse(m.body.until) - (Date.now() + 3600000)) < 60000);
  assert.equal((await get()).status, 429);
});

test("#5205 agent: the sandbox limited route drops the claude cache and forwards to the router", async () => {
  const { agent } = agentFixture();
  await agent.launch({ spec: spec("cl1"), cpus: 2, mem_gb: 3 });
  const rec = Object.values(agent.store.data.sandboxes ?? {}).find((x) => x.id === "cl1") ?? agent.store.data.sandboxes?.cl1;
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => { calls.push({ url: String(url), method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : null }); return new Response(JSON.stringify(String(url).endsWith("/limited") ? { account: 1, until: "2026-11-07T12:00:00.000Z" } : { token: `t${calls.length}`, account: 1 }), { status: 200 }); };
  const send = (req) => new Promise((resolve) => { agent.handle(req, { writeHead(s, h) { this.s = s; this.h = h ?? {}; }, setHeader() {}, end(b) { resolve({ status: this.s, body: JSON.parse(String(b)) }); } }); });
  const getCred = () => send({ method: "GET", url: "/sandboxes/cl1/creds/claude", headers: { authorization: `Bearer ${rec.credToken}` }, socket: {} });
  try {
    assert.equal((await getCred()).body.token, "t1");
    assert.equal((await getCred()).body.token, "t1", "cached");
    assert.equal((await getCred()).body.account, 1, "the sandbox learns its account");
    assert.equal((await send(jsonReq("POST", "/sandboxes/cl1/creds/claude/limited", { authorization: "Bearer nope" }, { reset_at: 1 }))).status, 401);
    const r = await send(jsonReq("POST", "/sandboxes/cl1/creds/claude/limited", { authorization: `Bearer ${rec.credToken}` }, { reset_at: 1800000000, account: 1, extra: "dropped" }));
    assert.equal(r.status, 200);
    const fwd = calls.find((c) => c.url.endsWith("/agent/creds/claude/limited"));
    assert.deepEqual([fwd.method, fwd.body], ["POST", { reset_at: 1800000000, account: 1 }]);
    assert.equal((await getCred()).body.token, "t3", "the cache was dropped: a fresh token");
  } finally { globalThis.fetch = realFetch; }
});

// #5274: POST /sandboxes/:id/stop signals the lane (teardown checkpoints) and keeps the sandbox; DELETE no longer 502s on a slow destroy.
const httpCall = (target, method, url, token) => new Promise((resolve) => {
  const req = { method, url, headers: { authorization: `Bearer ${token}` }, socket: {}, async *[Symbol.asyncIterator]() {} };
  target.handle(req, { writeHead(st) { this.s = st; }, setHeader() {}, end(b) { resolve({ status: this.s, body: b ? JSON.parse(b) : null }); } });
});

test("agent stop SIGTERMs a running lane and keeps the sandbox; unknown 404, exited 200 (#5274)", async () => {
  const { agent, docker } = agentFixture();
  await agent.launch({ spec: spec("s1"), cpus: 1, mem_gb: 1 });
  const r = await httpCall(agent, "POST", "/sandboxes/s1/stop", "agent-token");
  assert.equal(r.status, 202);
  assert.deepEqual(docker.kills, [[safeName("s1"), "TERM"]]);
  assert.ok(agent.store.data.sandboxes.s1, "stop must not destroy the sandbox");
  assert.equal((await httpCall(agent, "POST", "/sandboxes/s1/stop", "agent-token")).status, 200);
  assert.equal(docker.kills.length, 1);
  assert.equal((await httpCall(agent, "POST", "/sandboxes/nope/stop", "agent-token")).status, 404);
});

test("router forwards stop to the owning agent without dropping the sandbox (#5274)", async () => {
  const { router, calls } = routerFixture({ big: { cpus_free: 8, mem_free_gb: 16 } });
  await router.launch(spec("s2"));
  const r = await httpCall(router, "POST", "/sandboxes/s2/stop", "fd");
  assert.equal(r.status, 200);
  assert.ok(calls.includes("POST big/sandboxes/s2/stop"));
  assert.ok(router.store.data.sandboxes.s2);
});

test("router DELETE of a live sandbox waits past the 15s default and returns 2xx (#5274)", async () => {
  const { router, calls } = routerFixture({ big: { cpus_free: 8, mem_free_gb: 16 } });
  await router.launch(spec("s3"));
  const timeouts = [], orig = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => { timeouts.push(ms); return orig.call(AbortSignal, ms); };
  let r;
  try { r = await httpCall(router, "DELETE", "/sandboxes/s3", "fd"); } finally { AbortSignal.timeout = orig; }
  assert.equal(r.status, 200);
  assert.ok(calls.includes("DELETE big/sandboxes/s3"));
  assert.ok(timeouts.length && timeouts.every((ms) => ms >= 120000), `destroy timeout must exceed docker rm + volume rm: ${timeouts}`);
  assert.equal(router.store.data.sandboxes.s3, undefined);
});

// #5274 integration: the real remote transport -> router -> agent chain (in-process HTTP bridge, fake docker) for `--cancel --stop-remote`.
test("transport.stop through router and agent signals the lane; it exits interrupted with its checkpoint kept (#5274)", async () => {
  const { agent, docker } = agentFixture();
  const serve = (target) => (url, init) => new Promise((resolve) => {
    const u = new URL(url), chunks = init.body ? [Buffer.from(init.body)] : [];
    const req = { method: init.method, url: u.pathname + u.search, headers: Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])), socket: {}, async *[Symbol.asyncIterator]() { yield* chunks; } };
    target.handle(req, { writeHead(st) { this.s = st; }, setHeader() {}, end(b) { resolve(new Response(b || "{}", { status: this.s, headers: { "content-type": "application/json" } })); } });
  });
  // The router reaches the agent through the same bridge.
  const bridged = createRouter({ state_dir: tmpDir("cs-router-i-"), lane: { cpus: 2, mem_gb: 3 }, enroll_token: "e", forgedock_token: "fd", abandon_after_s: 1800 },
    { fetchFn: serve(agent), now: () => Date.now(), log: quiet });
  bridged.store.data.agents.a1 = { url: "http://a1:7711", token: "agent-token" };
  const transport = httpTransport({ endpoint: "http://pool", token: "fd", fetchFn: serve(bridged) });

  await transport.launch(spec("i1", { cpus: 1, mem_gb: 1 }));
  assert.equal(await transport.status("i1"), "running");
  assert.equal(await transport.stop("i1"), true, "pool must support stop, not 404/405");
  assert.deepEqual(docker.kills, [[safeName("i1"), "TERM"]]);
  // The lane's SIGTERM teardown writes its result and the container exits 143.
  const sb = agent.store.data.sandboxes.i1;
  mkdirSync(join(sb.dir, "result"), { recursive: true });
  writeFileSync(join(sb.dir, "result", "1.json"), JSON.stringify({ outcome: "deferred", reason: "run.interrupted", checkpoint: "kept" }));
  assert.equal(await transport.status("i1"), "exited");
  const res = await transport.result("i1"); // #6091: the placed agent's lane engine is recorded on the result
  assert.equal(typeof res.engineVersion, "string");
  delete res.engineVersion;
  const { imageVersion: _iv, ...core } = res; // #6476: the transport also reports the lane image version
  assert.deepEqual(core, { outcome: "deferred", reason: "run.interrupted", checkpoint: "kept" });
  assert.ok(agent.store.data.sandboxes.i1, "stop keeps the sandbox (checkpoint) until the dispatcher destroys it");
  assert.equal(await transport.destroy("i1"), true);
});

test("agent capacity reports disk_free_gb and per-sandbox sandbox_disk_mb; router /agents merges disk_used_mb (#5535)", async () => {
  const { agent } = agentFixture();
  const c = agent.capacity();
  assert.equal(typeof c.disk_free_gb, "number");
  assert.deepEqual(c.sandbox_disk_mb, {});
  const { router } = routerFixture({ a: { cpus_free: 2, mem_free_gb: 4, disk_free_gb: 9.5, sandbox_disk_mb: { p1: 42 } }, old: { cpus_free: 2, mem_free_gb: 4 } });
  router.store.data.sandboxes.p1 = { agent: "a", issue: 1, batch: null };
  router.store.data.sandboxes.p2 = { agent: "old", issue: 2, batch: null };
  let body = "";
  await router.handle({ method: "GET", url: "/agents", headers: { authorization: "Bearer fd" }, socket: {} }, { writeHead() {}, setHeader() {}, write(x) { body += x; }, end(x) { body += x ?? ""; } });
  const j = JSON.parse(body);
  assert.equal(j.sandboxes.p1.disk_used_mb, 42);
  assert.equal("disk_used_mb" in j.sandboxes.p2, false);
  assert.equal(j.agents.find((x) => x.name === "a").disk_free_gb, 9.5);
});

// #5688: CI runner events over the router (ci token POSTs, fd token GETs).
test("router /ci/events: ci token posts, only the fd token reads, long-poll answers in the same cycle", async () => {
  const router = createRouter({ state_dir: tmpDir("cs-ci-"), enroll_token: "e", forgedock_token: "fd", ci_tokens: ["ci-1", "ci-2"] }, { fetchFn: async () => new Response("{}"), log: quiet });
  const call = (method, url, auth, body) => new Promise((resolve) => {
    let status = 0;
    const req = { method, url, headers: auth ? { authorization: `Bearer ${auth}` } : {}, socket: {}, async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(JSON.stringify(body)); } };
    router.handle(req, { writeHead(st) { status = st; }, end(b) { resolve({ status, body: b ? JSON.parse(b) : null }); } });
  });
  const ev = (extra = {}) => ({ type: "step_failed", repo: "o/r", sha: "abc", run_id: 1, job: "unit", ts: "2026-11-15T00:00:00Z", ...extra });
  const q = "/ci/events?repo=o%2Fr&sha=abc";

  assert.equal((await call("POST", "/ci/events", "nope", ev())).status, 401);
  assert.equal((await call("POST", "/ci/events", null, ev())).status, 401);
  assert.equal((await call("GET", q, "ci-1")).status, 401, "a ci token cannot read");
  assert.equal((await call("GET", "/status", "ci-1")).status, 401, "a ci token cannot reach other routes");
  assert.equal((await call("POST", "/sandboxes/claim", "ci-1", {})).status, 401);

  const waiting = call("GET", `${q}&wait=5`, "fd");
  const t0 = performance.now();
  const posted = await call("POST", "/ci/events", "ci-2", ev({ lines: ["boom"] }));
  assert.equal(posted.status, 202);
  const got = await waiting;
  assert.ok(performance.now() - t0 < 1000);
  assert.equal(got.status, 200);
  assert.deepEqual([got.body.events.length, got.body.events[0].lines, got.body.next], [1, ["boom"], 1]);
  assert.ok(Number.isFinite(got.body.events[0].received_at));

  assert.equal((await call("POST", "/ci/events", "fd", [ev(), ev({ pr: 9 })])).status, 202, "the fd token may post too");
  assert.deepEqual((await call("GET", `${q}&since=1`, "fd")).body.events.map((e) => e.seq), [2, 3]);
  assert.equal((await call("GET", "/ci/events?repo=o%2Fr&pr=9", "fd")).body.events.length, 1);

  const missing = ev(); delete missing.sha;
  const r400 = await call("POST", "/ci/events", "ci-1", missing);
  assert.equal(r400.status, 400);
  assert.match(r400.body.error, /sha/);
  assert.equal((await call("POST", "/ci/events", "ci-1", ev({ lines: Array(41).fill("x") }))).status, 413);
  assert.equal((await call("POST", "/ci/events", "ci-1", Array(201).fill(ev()))).status, 413);
  assert.equal((await call("GET", "/ci/events?repo=o%2Fr", "fd")).status, 400);
  assert.equal((await call("GET", `${q}&wait=61`, "fd")).status, 400);
  assert.equal((await call("GET", "/health")).status, 200);
});

// #5735: per-agent lane ceiling across all batches.
const laneSpec = (batch, issue) => spec(`fdrsbx-${batch}-${issue}`, { issue, batch });
const bodyCall = (target, method, url, body) => new Promise((resolve) => {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  const req = { method, url, headers: { authorization: "Bearer fd", "content-type": "application/json" }, socket: {}, async *[Symbol.asyncIterator]() { yield* chunks; } };
  let out = "";
  target.handle(req, { writeHead(st) { this.s = st; }, setHeader() {}, write(x) { out += x; }, end(b) { out += b ?? ""; resolve({ status: this.s, body: out ? JSON.parse(out) : null }); } });
});

test("lane ceiling: two batches x 6 concurrent fdrsbx launches with max_lanes 2 place exactly 2; the rest are deferred 503 (#5735)", async () => {
  const { router } = routerFixture({ legion: { cpus_free: 64, mem_free_gb: 128 } });
  router.store.data.agents.legion.max_lanes = 2;
  const specs = [];
  for (let i = 1; i <= 6; i++) specs.push(laneSpec("b1", i), laneSpec("b2", 100 + i));
  const res = await Promise.all(specs.map((s) => router.launch(s)));
  assert.equal(res.filter((r) => r.status === 201).length, 2);
  const refused = res.filter((r) => r.status === 503);
  assert.equal(refused.length, 10);
  for (const r of refused) {
    assert.equal(r.body.code, "pool.host_lane_ceiling");
    assert.equal(r.body.error, "pool.host_lane_ceiling: legion 2/2 lanes used");
    assert.ok(r.retryAfter > 0);
    assert.equal(r.body.agents[0].name, "legion");
    assert.equal(r.body.agents[0].ceiling, 2);
  }
  assert.equal(Object.keys(router.store.data.sandboxes).length, 2);
  // An already-placed id re-launches idempotently (not re-checked).
  const placed = Object.keys(router.store.data.sandboxes)[0];
  assert.equal((await router.launch(spec(placed, { issue: 1 }))).status, 201);
  // A DELETE frees a slot; the next lane launch is placed.
  assert.equal((await bodyCall(router, "DELETE", `/sandboxes/${placed}`)).status, 200);
  assert.equal((await router.launch(laneSpec("b2", 999))).status, 201);
  assert.equal((await router.launch(laneSpec("b1", 998))).status, 503);
});

test("lane ceiling: other tenants' sandboxes place on a capped agent and are not counted (#5735)", async () => {
  const { router } = routerFixture({ legion: { cpus_free: 64, mem_free_gb: 128 } });
  router.store.data.agents.legion.max_lanes = 1;
  assert.equal((await router.launch(spec("tenant-a", { batch: null }))).status, 201);
  assert.equal((await router.launch(laneSpec("b1", 1))).status, 201);
  assert.equal((await router.launch(spec("tenant-b", { batch: null }))).status, 201);
  assert.equal((await router.launch(laneSpec("b2", 2))).status, 503);
  const j = (await bodyCall(router, "GET", "/agents")).body;
  assert.deepEqual(j.agents[0].lanes, { used: 1, ceiling: 1 });
  assert.equal(j.remote_lanes, 1);
  assert.ok(j.sandboxes["tenant-a"], "sandboxes map kept (#5535)");
});

test("lane ceiling: an uncapped agent has no ceiling; a capped one sends lanes to the next host (#5735)", async () => {
  const { router } = routerFixture({ big: { cpus_free: 32, mem_free_gb: 64 }, small: { cpus_free: 8, mem_free_gb: 16 } });
  router.store.data.agents.big.max_lanes = 1;
  const res = await Promise.all([1, 2, 3, 4].map((i) => router.launch(laneSpec("b1", i))));
  assert.deepEqual(res.map((r) => r.status), [201, 201, 201, 201]);
  assert.deepEqual(res.map((r) => r.body.agent).sort(), ["big", "small", "small", "small"]);
  const j = (await bodyCall(router, "GET", "/agents")).body;
  assert.deepEqual(Object.fromEntries(j.agents.map((a) => [a.name, a.lanes])), { big: { used: 1, ceiling: 1 }, small: { used: 3, ceiling: null } });
  assert.equal(j.remote_lanes, 4);
});

test("lane ceiling: claim() skips an agent at its ceiling (#5735)", async () => {
  const { router, calls } = routerFixture({ legion: { cpus_free: 64, mem_free_gb: 128 } });
  router.store.data.agents.legion.max_lanes = 1;
  router.store.data.sandboxes["fdrsbx-b1-1"] = { agent: "legion", issue: 1, batch: "b1" };
  const r = await router.claim(laneSpec("b2", 2));
  assert.equal(r.status, 404);
  assert.ok(!calls.some((c) => c.endsWith("/warm/claim")), "no warm claim sent to a capped agent");
});

test("lane ceiling: POST /agents/:name/limit sets and clears; router.json agents.<name>.max_lanes is the fallback; enroll keeps it (#5735)", async () => {
  const { router } = routerFixture({ legion: { cpus_free: 64, mem_free_gb: 128 } });
  assert.equal((await bodyCall(router, "POST", "/agents/legion/limit", { max_lanes: 0 })).status, 200);
  assert.equal(router.store.data.agents.legion.max_lanes, 0);
  assert.equal((await router.launch(laneSpec("b1", 1))).status, 503);
  assert.equal((await bodyCall(router, "POST", "/agents/nope/limit", { max_lanes: 1 })).status, 404);
  for (const bad of [-1, 1.5, "2"]) assert.equal((await bodyCall(router, "POST", "/agents/legion/limit", { max_lanes: bad })).status, 400);
  const cleared = await bodyCall(router, "POST", "/agents/legion/limit", { max_lanes: null });
  assert.equal(cleared.status, 200);
  assert.equal("max_lanes" in router.store.data.agents.legion, false);
  assert.equal((await router.launch(laneSpec("b1", 1))).status, 201);
  // Static fallback from router.json, overridden by the state entry.
  const fetchFn = async (url, init) => new Response(JSON.stringify(new URL(url).pathname === "/capacity" ? { cpus_free: 64, mem_free_gb: 128 } : { id: JSON.parse(init.body ?? "{}").spec?.id }), { status: new URL(url).pathname === "/sandboxes" ? 201 : 200, headers: { "content-type": "application/json" } });
  const r2 = createRouter({ state_dir: tmpDir("cs-router-cap-"), lane: { cpus: 2, mem_gb: 3 }, enroll_token: "e", forgedock_token: "fd", agents: { legion: { max_lanes: 1 } } }, { fetchFn, log: quiet });
  r2.store.data.agents.legion = { url: "http://legion:7711", token: "t" };
  assert.equal((await r2.launch(laneSpec("b1", 1))).status, 201);
  assert.equal((await r2.launch(laneSpec("b2", 2))).status, 503);
  r2.store.data.agents.legion.max_lanes = 2;
  assert.equal((await r2.launch(laneSpec("b2", 2))).status, 201);
  const en = r2.enroll({ token: "e", name: "legion", url: "http://legion:7711" });
  assert.equal(en.status, 200);
  assert.equal(r2.store.data.agents.legion.max_lanes, 2);
});

test("lane ceiling 503 through httpTransport is a retryable capacity error (deferred, not failed) (#5735)", async () => {
  const { router } = routerFixture({ legion: { cpus_free: 64, mem_free_gb: 128 } });
  router.store.data.agents.legion.max_lanes = 1;
  const serve = (target) => (url, init) => new Promise((resolve) => {
    const u = new URL(url), chunks = init.body ? [Buffer.from(init.body)] : [];
    const req = { method: init.method, url: u.pathname + u.search, headers: Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])), socket: {}, async *[Symbol.asyncIterator]() { yield* chunks; } };
    const hdr = {};
    target.handle(req, { writeHead(st, h) { this.s = st; Object.assign(hdr, h ?? {}); }, setHeader(k, v) { hdr[k.toLowerCase()] = String(v); }, end(b) { resolve(new Response(b || "{}", { status: this.s, headers: { "content-type": "application/json", ...hdr } })); } });
  });
  const transport = httpTransport({ endpoint: "http://pool", token: "fd", fetchFn: serve(router) });
  await transport.launch(laneSpec("b1", 1));
  const e = await transport.launch(laneSpec("b2", 2)).then(() => null, (x) => x);
  assert.ok(e, "the second lane launch must be refused");
  assert.equal(e.status, 503);
  assert.equal(e.retryable, true);
  assert.ok(e.retryInSeconds > 0, `retryInSeconds: ${e.retryInSeconds}`);
  assert.deepEqual(await transport.agentLanes(), { agents: [{ name: "legion", used: 1, ceiling: 1 }], total: 1 });
});

// #5856: priority classes, reservations, borrowing, idle_only.
const prio = (id, priority, extra = {}) => spec(id, { priority, ...extra });
const RES = [{ name: "marcode", cpus: 10, mem_gb: 20 }];
const resFixture = (opts = {}) => agentFixture({ allow_cpus: 12, allow_mem_gb: 31, reservations: RES, drain_grace_s: 0, ...opts });
const sharesOf = (args) => args[args.indexOf("--cpu-shares") + 1];

test("#5856 borrow lanes may use the whole host while the reservation is idle, with a low cpu weight", async () => {
  const { agent, docker } = resFixture();
  for (let i = 0; i < 6; i++) assert.equal((await agent.launch({ spec: prio(`b${i}`, "borrow"), cpus: 2, mem_gb: 4 })).status, 201);
  assert.equal(agent.capacity().cpus_free, 0);
  assert.equal(sharesOf(docker.runs[0]), "128");
});

test("#5856 reserved arrives while borrow is full: borrowers are throttled, the minimum is drained, reserved is admitted", async () => {
  const { agent, docker } = resFixture();
  const updates = [];
  docker.update = async (name, o) => { updates.push([name, o.cpuShares]); };
  for (let i = 0; i < 6; i++) await agent.launch({ spec: prio(`b${i}`, "borrow"), cpus: 2, mem_gb: 4 });
  const r = await agent.launch({ spec: prio("res1", "reserved", { reservation: "marcode" }), cpus: 4, mem_gb: 8 });
  assert.equal(r.status, 201);
  assert.equal(updates.length, 6, "every borrower throttled first");
  assert.ok(updates.every(([, w]) => w === 2));
  assert.equal(docker.kills.filter(([, s]) => s === "TERM").length, 2, "only as many as needed (4 cpus = 2 lanes) are asked to stop");
  assert.equal(sharesOf(docker.runs.at(-1)), "4096");
  assert.equal(Object.values(agent.store.data.sandboxes).filter((s) => s.drained).length, 2);
});

test("#5856 reserved is admitted within its reservation even when lanes use everything", async () => {
  const { agent } = resFixture();
  for (let i = 0; i < 6; i++) await agent.launch({ spec: prio(`b${i}`, "borrow"), cpus: 2, mem_gb: 4 });
  assert.equal(agent.capacity().cpus_free, 0);
  assert.equal((await agent.launch({ spec: prio("r1", "reserved"), cpus: 10, mem_gb: 20 })).status, 201);
});

test("#5856 reserved admission matrix: whole reservation, over-reservation, unknown reservation, bad priority", async () => {
  const { agent } = resFixture();
  for (let i = 0; i < 6; i++) await agent.launch({ spec: prio(`b${i}`, "borrow"), cpus: 2, mem_gb: 4 });
  const whole = await agent.launch({ spec: prio("r1", "reserved"), cpus: 10, mem_gb: 20 });
  assert.equal(whole.status, 201);
  const over = await agent.launch({ spec: prio("r2", "reserved"), cpus: 1, mem_gb: 1 });
  assert.equal(over.status, 503);
  assert.equal(over.body.code, "pool.reservation_full");
  assert.equal((await agent.launch({ spec: prio("r3", "reserved", { reservation: "nope" }), cpus: 1, mem_gb: 1 })).status, 400);
  await assert.rejects(agent.launch({ spec: prio("r4", "urgent"), cpus: 1, mem_gb: 1 }), { status: 400 });
});

test("#5856 borrow is refused while the reservation is in use; normal stays out of reserved space", async () => {
  const { agent } = resFixture();
  await agent.launch({ spec: prio("r1", "reserved"), cpus: 10, mem_gb: 20 });
  assert.equal((await agent.launch({ spec: prio("b1", "borrow"), cpus: 3, mem_gb: 4 })).status, 503); // only 2 cpus physically left
  assert.equal((await agent.launch({ spec: prio("b2", "borrow"), cpus: 2, mem_gb: 4 })).status, 201);
  const { agent: a2 } = resFixture();
  assert.equal((await a2.launch({ spec: prio("n1", "normal"), cpus: 2, mem_gb: 4 })).status, 201);
  assert.equal((await a2.launch({ spec: prio("n2", "normal"), cpus: 1, mem_gb: 1 })).status, 503); // 12 - 10 reserved = 2 unreserved
});

test("#5856 memory pressure: reclaim picks borrowers (newest first) until memory fits, never normal", async () => {
  const { agent, docker, advance } = agentFixture({ allow_cpus: 12, allow_mem_gb: 24, reservations: [{ name: "m", cpus: 4, mem_gb: 16 }], drain_grace_s: 0 });
  await agent.launch({ spec: prio("n1", "normal"), cpus: 1, mem_gb: 2 });
  advance(1000); await agent.launch({ spec: prio("old", "borrow"), cpus: 1, mem_gb: 11 });
  advance(1000); await agent.launch({ spec: prio("new", "borrow"), cpus: 1, mem_gb: 11 });
  const r = await agent.launch({ spec: prio("res", "reserved"), cpus: 1, mem_gb: 12 });
  assert.equal(r.status, 201);
  assert.deepEqual(docker.kills.filter(([, s]) => s === "TERM").map(([n]) => n), [safeName("new"), safeName("old")]);
  assert.equal(agent.store.data.sandboxes.n1.state, "running");
});

test("#5856 weights return once no reserved sandbox runs", async () => {
  const { agent, docker } = resFixture();
  const updates = [];
  docker.update = async (name, o) => { updates.push(o.cpuShares); };
  await agent.launch({ spec: prio("b1", "borrow"), cpus: 2, mem_gb: 4 });
  await agent.launch({ spec: prio("r1", "reserved"), cpus: 10, mem_gb: 20 });
  assert.deepEqual(updates, [2]);
  docker.containers.set(safeName("r1"), { running: false, exitCode: 0, finishedAt: new Date().toISOString() });
  await agent.reap();
  assert.deepEqual(updates, [2, 128]);
});

test("#5856 idle_only agent without reservations: borrow admitted only above the headroom floor, drained when owner load rises", async () => {
  let h = { ok: true, load_per_core: 0.1, mem_available_gb: 20 };
  const { agent, docker } = agentFixture({ idle_only: true, cores: 8, drain_grace_s: 0, live: () => h });
  assert.equal((await agent.launch({ spec: prio("b1", "borrow"), cpus: 1, mem_gb: 1 })).status, 201);
  assert.equal(sharesOf(docker.runs[0]), "128");
  h = { ok: true, load_per_core: 0.1, mem_available_gb: 1 };
  const low = await agent.launch({ spec: prio("b2", "borrow"), cpus: 1, mem_gb: 1 });
  assert.equal(low.status, 503);
  assert.equal(low.body.code, "pool.not_idle");
  h = { ok: true, load_per_core: 0.9, mem_available_gb: 20 };
  assert.equal((await agent.launch({ spec: prio("b3", "borrow"), cpus: 1, mem_gb: 1 })).status, 503);
  const updates = [];
  docker.update = async (n, o) => { updates.push(o.cpuShares); };
  await agent.reap();
  assert.deepEqual(updates, [2], "throttled first");
  assert.equal(docker.kills.length, 0);
  await agent.reap();
  assert.equal(docker.kills.filter(([, s]) => s === "TERM").length, 1, "drained when throttling was not enough");
  assert.equal(agent.store.data.sandboxes.b1.state, "exited");
});

test("#5856 capacity reports reserved vs borrowable headroom; flat agents add no fields", async () => {
  const { agent } = resFixture();
  await agent.launch({ spec: prio("b1", "borrow"), cpus: 2, mem_gb: 4 });
  await agent.launch({ spec: prio("r1", "reserved"), cpus: 4, mem_gb: 8 });
  const c = agent.capacity();
  assert.equal(c.cpus_borrowable, 6);
  assert.equal(c.cpus_free_unreserved, 0);
  assert.deepEqual(c.reservations[0], { name: "marcode", cpus: 10, mem_gb: 20, cpus_used: 4, mem_used_gb: 8, cpus_free: 6, mem_free_gb: 12 });
  const flat = agentFixture().agent.capacity();
  assert.equal(flat.reservations, undefined);
  assert.equal(flat.cpus_borrowable, undefined);
});

test("#5885 capacity says why borrowed lanes are throttled and drained under idle_only; flat agents add no such fields", async () => {
  let h = { ok: true, load_per_core: 0.1, mem_available_gb: 20 };
  const { agent } = agentFixture({ idle_only: true, cores: 8, drain_grace_s: 0, live: () => h });
  await agent.launch({ spec: prio("b1", "borrow"), cpus: 1, mem_gb: 1 });
  assert.deepEqual([agent.capacity().idle_gate, agent.capacity().throttled, agent.capacity().last_drain], [null, 0, null]);
  h = { ok: true, load_per_core: 0.9, mem_available_gb: 20 };
  await agent.reap();
  let c = agent.capacity();
  assert.match(c.idle_gate, /^owner load 0\.90\/core/);
  assert.equal(c.throttled, 1);
  await agent.reap();
  c = agent.capacity();
  assert.equal(c.throttled, 0);
  assert.equal(c.last_drain.sandbox, "b1");
  assert.match(c.last_drain.reason, /^owner busy: owner load 0\.90\/core/);
  assert.ok(!Number.isNaN(Date.parse(c.last_drain.at)));
  const flat = agentFixture().agent.capacity();
  for (const k of ["idle_gate", "throttled", "last_drain"]) assert.equal(k in flat, false, k);
  assert.equal(flat.owner_paused, false);
});

test("#5885 owner pause refuses launches with 503 until resume, survives a restart and a resize drain", async () => {
  const { agent, dir } = agentFixture();
  const req = (method, url, token = "agent-token", body = {}) => new Promise((resolve) => {
    agent.handle({ method, url, headers: { authorization: `Bearer ${token}` }, socket: {}, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); } }, { writeHead(st) { this.s = st; }, setHeader() {}, end(b) { resolve({ status: this.s, body: b ? JSON.parse(b) : null }); } });
  });
  assert.equal((await req("POST", "/pause", "wrong")).status, 401);
  assert.equal(agent.capacity().owner_paused, false);
  const p = await req("POST", "/pause");
  assert.deepEqual([p.status, p.body.owner_paused], [200, true]);
  assert.deepEqual([agent.capacity().paused, agent.capacity().owner_paused], [true, true]);
  const refused = await agent.launch({ spec: spec("p1"), cpus: 1, mem_gb: 1 });
  assert.equal(refused.status, 503);
  // a restarted agent on the same state dir stays paused
  const again = createAgent({ elastic_lanes: false, name: "a1", listen: { host: "127.0.0.1", port: 7711 }, state_dir: dir, allow_cpus: 4, allow_mem_gb: 8, token: "agent-token" }, { docker: fakeDocker(), log: quiet, live: () => ({ ok: true }), vm: () => ({ cpus: 64, mem_gb: 256, swap_gb: 0 }) });
  assert.equal(again.capacity().owner_paused, true);
  // an idle resize clears the resize pause (cfg.paused) but never the owner's
  if (!onWsl) { // an idle resize on WSL would rewrite the real .wslconfig
    assert.equal((await req("POST", "/admin/resize", "agent-token", { cpus: 2, mem_gb: 4 })).status, 202);
    assert.equal(agent.capacity().paused, true);
  }
  const r = await req("POST", "/resume");
  assert.deepEqual([r.status, r.body.owner_paused], [200, false]);
  assert.deepEqual([agent.capacity().paused, agent.capacity().owner_paused], [false, false]);
  assert.equal((await agent.launch({ spec: spec("p2"), cpus: 1, mem_gb: 1 })).status, 201);
});

test("#5885 resize drain pause is independent of the owner pause", async () => {
  const { agent } = agentFixture();
  await agent.launch({ spec: spec("d1"), cpus: 1, mem_gb: 1 });
  const body = { cpus: 2, mem_gb: 4, drain: true };
  const res = await new Promise((resolve) => agent.handle({ method: "POST", url: "/admin/resize", headers: { authorization: "Bearer agent-token" }, socket: {}, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); } }, { writeHead(st) { this.s = st; }, setHeader() {}, end(b) { resolve({ status: this.s, body: JSON.parse(b) }); } }));
  assert.equal(res.status, 202);
  assert.deepEqual([agent.capacity().paused, agent.capacity().owner_paused], [true, false]);
});

test("#5856 flat agent ignores priority for admission and adds no cpu weight", async () => {
  const { agent, docker } = agentFixture();
  assert.equal((await agent.launch({ spec: prio("b1", "borrow"), cpus: 4, mem_gb: 8 })).status, 201);
  assert.ok(!docker.runs[0].includes("--cpu-shares"));
  assert.equal((await agent.launch({ spec: prio("b2", "borrow"), cpus: 1, mem_gb: 1 })).status, 503);
});

test("#5856 router places borrow on the host with free non-reserved capacity and reserved on the host holding the reservation", async () => {
  const caps = {
    a: { cpus_free: 8, mem_free_gb: 16, cpus_free_unreserved: 0, mem_free_unreserved_gb: 0, reservations: [{ name: "marcode", cpus: 8, mem_gb: 16, cpus_free: 8, mem_free_gb: 16 }] },
    b: { cpus_free: 6, mem_free_gb: 12, cpus_free_unreserved: 6, mem_free_unreserved_gb: 12 },
  };
  const { router } = routerFixture(caps);
  assert.equal((await router.launch(spec("pb1", { priority: "borrow" }))).body.agent, "b");
  assert.equal((await router.launch(spec("pr1", { priority: "reserved", reservation: "marcode" }))).body.agent, "a");
  assert.equal((await router.launch(spec("pn1", { priority: "normal" }))).body.agent, "b");
});

test("#6063 router repos.<slug>.priority overrides the lane spec's class; invalid values are ignored", async () => {
  const caps = () => ({
    a: { cpus_free: 8, mem_free_gb: 16, cpus_free_unreserved: 0, mem_free_unreserved_gb: 0, reservations: [{ name: "marcode", cpus: 8, mem_gb: 16, cpus_free: 8, mem_free_gb: 16 }] },
    b: { cpus_free: 6, mem_free_gb: 12, cpus_free_unreserved: 6, mem_free_unreserved_gb: 12 },
  });
  const reserved = routerFixture(caps(), { priority: "reserved", reservation: "marcode" });
  assert.equal((await reserved.router.launch(spec("rp1", { priority: "borrow" }))).body.agent, "a");
  const unset = routerFixture(caps());
  assert.equal((await unset.router.launch(spec("rp2", { priority: "borrow" }))).body.agent, "b");
  const bad = routerFixture(caps(), { priority: "urgent" });
  assert.equal((await bad.router.launch(spec("rp3", { priority: "borrow" }))).body.agent, "b");
});

test("#6063 claim() posts the spec with the repo priority class", async () => {
  const { router, bodies } = routerFixture({ a: { cpus_free: 8, mem_free_gb: 16 } }, { priority: "reserved", reservation: "marcode" });
  await router.claim(spec("rc1", { priority: "borrow" }));
  const posted = bodies.find((b) => b.path === "/warm/claim").body.spec;
  assert.equal(posted.priority, "reserved");
  assert.equal(posted.reservation, "marcode");
});

test("#5856 lanes launch with priority borrow", async () => {
  const sent = [];
  const t = httpTransport({ url: "http://r", token: "t", fetchFn: async (u, o) => { sent.push(JSON.parse(o.body)); return { status: 201, ok: true, headers: { get: () => null }, json: async () => ({}), text: async () => "{}" }; } });
  await t.launch({ id: "x", priority: "borrow" });
  assert.equal(sent[0].priority, "borrow");
});

test("#5856 throttle sets a low cpu weight and a halved soft memory limit, restored afterwards", async () => {
  const { agent, docker } = resFixture();
  const updates = [];
  docker.update = async (name, o) => { updates.push(o); };
  await agent.launch({ spec: prio("b1", "borrow"), cpus: 2, mem_gb: 4 });
  await agent.launch({ spec: prio("r1", "reserved"), cpus: 10, mem_gb: 20 });
  docker.containers.set(safeName("r1"), { running: false, exitCode: 0, finishedAt: new Date().toISOString() });
  await agent.reap();
  assert.deepEqual(updates, [{ cpuShares: 2, memoryReservationMb: 2048 }, { cpuShares: 128, memoryReservationMb: 4096 }]);
});

test("#5856 a drained lane is reported to the dispatcher as deferred sandbox.capacity and relaunches fresh under the same id", async () => {
  const { agent, docker } = resFixture();
  for (let i = 0; i < 6; i++) await agent.launch({ spec: prio(`b${i}`, "borrow"), cpus: 2, mem_gb: 4 });
  await agent.launch({ spec: prio("r1", "reserved"), cpus: 4, mem_gb: 8 });
  const drained = Object.values(agent.store.data.sandboxes).find((s) => s.drained);
  assert.ok(drained);
  const get = (url) => new Promise((resolve) => agent.handle({ method: "GET", url, headers: { authorization: "Bearer agent-token" }, socket: {} }, { writeHead(st) { this.s = st; }, setHeader() {}, end(b) { resolve({ s: this.s, b: JSON.parse(String(b || "{}")) }); } }));
  const res = await get(`/sandboxes/${drained.id}/result`);
  assert.equal(res.s, 200);
  assert.equal(res.b.drained, true);
  // the dispatcher maps it to a retryable deferral
  const t = httpTransport({ url: "http://r", token: "t", fetchFn: async () => ({ status: 200, ok: true, headers: { get: () => null }, json: async () => res.b, text: async () => JSON.stringify(res.b) }) });
  const mapped = await t.result(drained.id);
  assert.equal(mapped.terminalReason, "deferred");
  assert.equal(mapped.code, "sandbox.capacity");
  // free the reserved capacity, then the same id launches again as a new container
  docker.containers.set(safeName("r1"), { running: false, exitCode: 0, finishedAt: new Date().toISOString() });
  await agent.reap();
  const runs = docker.runs.length;
  assert.equal((await agent.launch({ spec: prio(drained.id, "borrow"), cpus: 2, mem_gb: 4 })).status, 201);
  assert.ok(docker.runs.length > runs);
  assert.equal(agent.store.data.sandboxes[drained.id].drained, undefined);
});

test("#5856 router places a borrow lane on another host when its previous host is now full", async () => {
  const caps = { a: { cpus_free: 8, mem_free_gb: 16 }, b: { cpus_free: 4, mem_free_gb: 8 } };
  const { router } = routerFixture(caps);
  assert.equal((await router.launch(spec("rs1", { priority: "borrow" }))).body.agent, "a");
  caps.a.building = true; // stands in for an agent 503 (reserved work took the host)
  const again = await router.launch(spec("rs1", { priority: "borrow" }));
  assert.equal(again.status, 201);
  assert.equal(again.body.agent, "b");
  assert.equal(router.store.data.sandboxes.rs1.agent, "b");
});

// #5881: a label-aware fake daemon shared by two agents and a foreign workload.
function sharedDaemon() {
  const labelsOf = new Map(); // container or volume name -> labels
  const d = fakeDocker();
  const has = (n, want) => [].concat(want).every((l) => (labelsOf.get(n) ?? []).includes(l));
  const run = d.run.bind(d);
  d.run = async function (args) {
    const ls = args.flatMap((a, i) => (args[i - 1] === "--label" ? [a] : []));
    labelsOf.set(args[args.indexOf("--name") + 1], ls);
    return run(args);
  };
  d.listLabelled = async (want) => [...d.containers.keys()].filter((n) => has(n, want));
  d.listVolumes = async (prefix, want = []) => [...d.volumes].filter((v) => v.startsWith(prefix) && has(v, want));
  d.createVolume = async (n, l) => { d.volumes.add(n); labelsOf.set(n, l); };
  d.foreign = (name, labels) => { d.containers.set(name, { running: true }); labelsOf.set(name, labels); };
  d.foreignVolume = (name, labels) => { d.volumes.add(name); labelsOf.set(name, labels); };
  return d;
}

test("reap, orphan-volume and work sweep touch only this agent's labelled resources (#5881)", async () => {
  const docker = sharedDaemon();
  const mkAgent = (name) => createAgent({ name, listen: { host: "127.0.0.1", port: 7711 }, router_url: "http://router:7710", state_dir: tmpDir("cs-agent-"), allow_cpus: 4, allow_mem_gb: 8, lease_ttl_s: 600, token: "t" }, { docker, now: () => 1_000_000, log: quiet, live: () => ({ ok: true }), vm: () => ({ cpus: 64, mem_gb: 256, swap_gb: 0 }) });
  const a = mkAgent("agent-a"), b = mkAgent("agent-b");
  await a.launch({ spec: spec("la"), cpus: 1, mem_gb: 1 });
  await b.launch({ spec: spec("lb"), cpus: 1, mem_gb: 1 });
  assert.ok(docker.runs[0].includes("computeshare.agent=agent-a") && docker.runs[1].includes("computeshare.agent=agent-b"));
  docker.foreign("legacy-cs", ["computeshare=1"]);
  docker.foreign("someone-elses", ["app=db"]);
  docker.foreign("cs-orphan-a", ["computeshare=1", "computeshare.agent=agent-a"]);
  docker.foreignVolume("cs-work-b", ["computeshare.agent=agent-b"]);
  docker.foreignVolume("cs-work-foreign", []);
  docker.foreignVolume("cs-work-a", ["computeshare.agent=agent-a"]);
  const pruned = [];
  docker.pruneWorkDirs = async (v) => { pruned.push(v); };
  await a.reap();
  assert.ok(docker.containers.has(safeName("lb")), "B's lane survives A's reap");
  assert.ok(docker.containers.has("legacy-cs") && docker.containers.has("someone-elses"), "unlabelled and foreign containers survive");
  assert.ok(!docker.containers.has("cs-orphan-a"), "A's own orphan is removed");
  assert.ok(docker.volumes.has("cs-work-b") && docker.volumes.has("cs-work-foreign"), "foreign work volumes survive");
  assert.ok(!docker.volumes.has("cs-work-a"), "A's own orphan volume is removed");
  assert.ok(!pruned.some((v) => v === "cs-work-b"));
});

test("an explicit agent_id gives the agent its own cache volume, labelled with the agent (#5881)", async () => {
  const { agent, docker } = agentFixture({ agent_id: "Donor.1" });
  const created = [];
  docker.createVolume = async (n, l) => { created.push([n, l]); };
  await agent.launch({ spec: spec("c1"), cpus: 1, mem_gb: 1 });
  assert.deepEqual(created[0], ["cs-cache-donor.1-o-r", ["computeshare.cache=1", "computeshare.agent=donor.1"]]);
});

test("pool status prints per-repo depcache bytes", () => {
  const lines = depcacheLines([{ name: "legion", cache_volumes: { "cs-cache-alterlab": { size_gb: 324, depcache_gb: { "rapiercraftstudios_alterlab": 322, other: 1.5 } } } }, { name: "bare", cache_volumes: { v: { size_gb: 1 } } }]);
  assert.deepEqual(lines, ["legion cs-cache-alterlab: depcache rapiercraftstudios_alterlab 322 GB, other 1.5 GB"]);
});

// #6574: the idle_only gate must not count the borrowed lanes' own CPU as owner load.
test("#6574 idle host with borrowed lanes at full CPU is not drained", async () => {
  // loadavg (1.6/core) is inflated by the lanes themselves; the instantaneous host busy (0.7/core) is just their 5.6 cores.
  let h = { ok: true, load_per_core: 0.1, mem_available_gb: 20 };
  const { agent, docker } = agentFixture({ idle_only: true, cores: 8, allow_cpus: 8, allow_mem_gb: 16, drain_grace_s: 0, live: () => h });
  for (let i = 0; i < 5; i++) { assert.equal((await agent.launch({ spec: prio(`n${i}`, "borrow"), cpus: 1, mem_gb: 1 })).status, 201); }
  h = { ok: true, load_per_core: 1.6, cpu_busy_per_core: 0.7, mem_available_gb: 20 };
  docker.stats = async () => Object.fromEntries(docker.runs.map((a) => [a[a.indexOf("--name") + 1], { cpu: 1.12, mem_gb: 1 }]));
  const updates = [];
  docker.update = async (n, o) => { updates.push(o.cpuShares); };
  await agent.reap(); await agent.reap();
  assert.deepEqual(updates, [], "not throttled");
  assert.equal(docker.kills.length, 0, "not drained");
});

test("#6574 reserved-lane and outside load above the threshold still throttles, then drains", async () => {
  let h = { ok: true, load_per_core: 0.1, mem_available_gb: 20 };
  const { agent, docker } = agentFixture({ idle_only: true, cores: 8, allow_cpus: 8, reservations: RES, drain_grace_s: 0, live: () => h });
  assert.equal((await agent.launch({ spec: prio("r1", "reserved"), cpus: 2, mem_gb: 2 })).status, 201);
  assert.equal((await agent.launch({ spec: prio("b1", "borrow"), cpus: 1, mem_gb: 1 })).status, 201);
  h = { ok: true, load_per_core: 0.9, cpu_busy_per_core: 0.9, mem_available_gb: 20 };
  docker.stats = async () => ({ "cs-r1": { cpu: 2, mem_gb: 1 }, "cs-b1": { cpu: 0.2, mem_gb: 1 } });
  const updates = [];
  docker.update = async (n, o) => { updates.push(o.cpuShares); };
  await agent.reap();
  assert.deepEqual(updates, [2], "throttled first");
  await agent.reap();
  assert.equal(docker.kills.filter(([, s]) => s === "TERM").length, 1, "then drained");
});

test("#6758 a drained lane that wrote its own run.interrupted result is reported as sandbox.capacity; a plain SIGTERM stays run.interrupted", async () => {
  const { agent, docker } = resFixture();
  for (let i = 0; i < 6; i++) await agent.launch({ spec: prio(`b${i}`, "borrow"), cpus: 2, mem_gb: 4 });
  await agent.launch({ spec: prio("r1", "reserved", { reservation: "marcode" }), cpus: 8, mem_gb: 16 });
  const sbs = Object.values(agent.store.data.sandboxes);
  const drained = sbs.filter((s) => s.drained), plain = sbs.find((s) => !s.drained && s.id.startsWith("b"));
  assert.ok(drained.length >= 4 && plain, `need >=4 drains in a row, got ${drained.length}`);
  const interrupted = JSON.stringify({ terminalReason: "deferred", code: "run.interrupted", detail: "interrupted by SIGTERM" });
  for (const s of [...drained, plain]) { mkdirSync(join(s.dir, "result"), { recursive: true }); writeFileSync(join(s.dir, "result", "1.json"), interrupted); }
  const get = (url) => new Promise((resolve) => agent.handle({ method: "GET", url, headers: { authorization: "Bearer agent-token" }, socket: {} }, { writeHead(st) { this.s = st; }, setHeader() {}, end(b) { resolve({ s: this.s, b: JSON.parse(b) }); } }));
  for (const s of drained) { // every drain in a row stays uncapped capacity
    const res = await get(`/sandboxes/${s.id}/result`);
    const t = httpTransport({ url: "http://r", token: "t", fetchFn: async () => ({ status: 200, ok: true, headers: { get: () => null }, json: async () => res.b, text: async () => JSON.stringify(res.b) }) });
    assert.equal((await t.result(s.id)).code, "sandbox.capacity");
  }
  assert.equal((await get(`/sandboxes/${plain.id}/result`)).b.code, "run.interrupted");
});
