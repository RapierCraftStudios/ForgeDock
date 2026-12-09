// #6772: a lane re-placed after its agent was lost creates a fresh sandbox instead of looping on "container missing".
import { test } from "node:test";
import assert from "node:assert/strict";
import { createAgent } from "../pool/agent.mjs";
import { createRouter } from "../pool/router.mjs";
import { tmpDir } from "./_tmp.mjs";
const quiet = { info() {}, warn() {}, error() {} };
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const spec = (id) => ({ id, issue: 1, batch: "b1", repo: { slug: "o/r", url: "https://github.com/o/r.git", ref: "staging" }, command: ["forgedock", "run-issue", "1"], result_file: "/result/1.json" });

test("agent: relaunch of an id whose container vanished creates a fresh container", async () => {
  let present = true;
  const docker = { runs: [], async run(a) { this.runs.push(a); present = true; return "cid"; }, async inspect() { return present ? { running: true, exitCode: 0, startedAt: new Date().toISOString(), finishedAt: "" } : null; }, async kill() { return true; },
    async pause() {}, async unpause() {}, async remove() {}, async listLabelled() { return []; }, async wipe() {}, async removeWorkDir() {}, async pruneWorkDirs() {}, async listVolumes() { return []; } };
  const agent = createAgent({ name: "a1", listen: { host: "127.0.0.1", port: 7711 }, router_url: "http://r:7710", state_dir: tmpDir("p1-"), allow_cpus: 16, allow_mem_gb: 32, lease_ttl_s: 600, token: "t", fstrim: false },
    { docker, trim: async () => ({ ok: true }), now: () => 1_000_000, log: quiet, live: () => ({ ok: true, load_per_core: 0.2, mem_available_gb: 20 }), vm: () => ({ cpus: 64, mem_gb: 256, swap_gb: 0 }), hostDisk: () => null, hostMem: () => null });
  assert.equal((await agent.launch({ spec: spec("fdrsbx-b-1"), cpus: 1, mem_gb: 1 })).status, 201);
  const first = docker.runs.length;
  present = false;
  const r = await agent.launch({ spec: spec("fdrsbx-b-1"), cpus: 1, mem_gb: 1 });
  assert.ok(docker.runs.length > first);
  assert.notEqual(r.body?.state, "exited");
});

test("router: a lane on an agent unreachable past the grace is re-placed on a healthy agent", async () => {
  let t = 5_000_000; const down = { ok: false }; const posts = [];
  const fetchFn = async (url, init) => {
    const u = new URL(url);
    if (u.host === "lost:7711" && down.ok) return Promise.reject(new Error("fetch failed"));
    if (u.pathname === "/capacity") return json(200, { cpus_free: u.host === "lost:7711" ? 16 : 8, mem_free_gb: 32, active: 0 });
    if (u.pathname === "/sandboxes" && init.method === "POST") { posts.push(u.host); return json(201, { id: JSON.parse(init.body).spec.id, state: "running" }); }
    return json(200, { state: "running" });
  };
  const router = createRouter({ state_dir: tmpDir("p2-"), lane: { cpus: 2, mem_gb: 3 }, enroll_token: "e", forgedock_token: "fd", abandon_after_s: 1800, adopt_grace_min: 10, repos: {} }, { fetchFn, now: () => t, log: quiet });
  router.store.data.agents.lost = { url: "http://lost:7711", token: "t" };
  await router.launch(spec("fdrsbx-b-1"));
  down.ok = true;
  router.store.data.agents.healthy = { url: "http://healthy:7711", token: "t" };
  t += 60 * 60_000;
  const r = await router.launch(spec("fdrsbx-b-1"));
  assert.equal(r.status, 201);
  assert.equal(posts.at(-1), "healthy:7711");
});
