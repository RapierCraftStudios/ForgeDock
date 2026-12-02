// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6476 (R3 of #6036): the lane image an agent serves (version, where provideLaneImage got it, tag) shows in its capacity, the
// launch answer and the lane env (FORGE_IMAGE_*, read by the lane-audit stamp); the router passes it beside engine_version.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createAgent } from "../pool/agent.mjs";
import { createRouter } from "../pool/router.mjs";
import { laneImageTag, versionOf } from "../pool/version.mjs";
import { LANE_REGISTRY_IMAGE } from "../pool/lane-image.mjs";
import { tmpDir } from "./_tmp.mjs";

const quiet = { info() {}, warn() {}, error() {} };
const RUN = versionOf(process.cwd());
const DIGEST = `sha256:${"a".repeat(64)}`;
const spec = (id, extra = {}) => ({ id, issue: 1, batch: "b1", repo: { slug: "o/r", url: "https://github.com/o/r.git", ref: "staging" }, command: ["forgedock", "run-issue", "1"], result_file: "/result/1.json", ...extra });

function fixture({ present = false, pullOk = true, cfg = {} } = {}) {
  const calls = [];
  const docker = {
    runs: [], calls,
    async hasImage() { return present; },
    async pull(ref) { calls.push(`pull ${ref}`); if (!pullOk) throw new Error("pull refused"); },
    async imageRepoDigests(ref) { return [ref]; },
    async imageLabel() { return RUN.image; },
    async tag(a, b) { calls.push(`tag ${b}`); },
    async build(dir, tag) { calls.push(`build ${tag}`); },
    async removeImage() {}, async listImages() { return []; }, async listContainerImages() { return []; },
    envs: [],
    async run(args) { this.runs.push(args); const i = args.indexOf("--env-file"); if (i >= 0) this.envs.push(readFileSync(args[i + 1], "utf8")); return "cid"; }, // the env file is removed once the lane started
    async inspect() { return { running: true, exitCode: 0, startedAt: new Date().toISOString(), finishedAt: "" }; },
    async remove() {}, async kill() { return true; }, async listLabelled() { return []; }, async wipe() {},
    async removeWorkDir() {}, async pruneWorkDirs() {}, async listVolumes() { return []; }, async removeVolume() {},
  };
  const agent = createAgent({ name: "a1", listen: { host: "127.0.0.1", port: 7711 }, router_url: "http://router:7710", state_dir: tmpDir("cs-imgtel-"), allow_cpus: 32, allow_mem_gb: 64, lease_ttl_s: 600, token: "t", code_root: process.cwd(), ...cfg },
    { docker, now: () => 1_000_000, log: quiet, live: () => ({ ok: true }), hostDisk: () => ({ gb: 500, path: "/mnt/c" }), fetchDigest: async () => ({ digest: DIGEST, recipe: RUN.image }) });
  return { agent, docker, calls };
}
const laneEnv = (docker) => Object.fromEntries(docker.envs.at(-1).trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));

test("a pulled lane image reports its version, source and tag in capacity, the launch answer and the lane env", async () => {
  const f = fixture();
  await f.agent.ensureImage();
  assert.ok(f.calls.includes(`pull ${LANE_REGISTRY_IMAGE}@${DIGEST}`));
  const cap = f.agent.capacity();
  assert.equal(cap.image_version, RUN.version);
  assert.equal(cap.image_source, "pulled");
  assert.equal(cap.image_tag, laneImageTag(RUN.version));
  assert.equal(cap.version, RUN.version); // the engine version stays where it was
  const r = await f.agent.launch({ spec: spec("l1"), cpus: 1, mem_gb: 1 });
  assert.equal(r.status, 201);
  assert.equal(r.body.image_version, RUN.version);
  assert.equal(r.body.image_source, "pulled");
  const env = laneEnv(f.docker);
  assert.equal(env.FORGE_IMAGE_VERSION, RUN.version);
  assert.equal(env.FORGE_IMAGE_SOURCE, "pulled");
  assert.equal(env.FORGE_IMAGE_TAG, laneImageTag(RUN.version));
});

test("a failed pull reports `built`; an image already present reports `present`", async () => {
  const b = fixture({ pullOk: false });
  await b.agent.ensureImage();
  assert.equal(b.agent.capacity().image_source, "built");
  const p = fixture({ present: true });
  await p.agent.ensureImage();
  assert.equal(p.agent.capacity().image_source, "present");
  assert.ok(!p.calls.some((c) => c.startsWith("pull") || c.startsWith("build")));
});

test("before ensureImage resolves the version and tag show, the source does not", () => {
  const cap = fixture().agent.capacity();
  assert.equal(cap.image_version, RUN.version);
  assert.equal("image_source" in cap, false);
});

test("a custom cfg.image reports its tag only: it has no published version", async () => {
  const f = fixture({ present: true, cfg: { image: "my/lane:7" } });
  await f.agent.ensureImage();
  const cap = f.agent.capacity();
  assert.equal(cap.image_tag, "my/lane:7");
  assert.equal("image_version" in cap, false);
  await f.agent.launch({ spec: spec("c1"), cpus: 1, mem_gb: 1 });
  const env = laneEnv(f.docker);
  assert.equal(env.FORGE_IMAGE_TAG, "my/lane:7");
  assert.equal(env.FORGE_IMAGE_VERSION, undefined);
});

test("the self-update's source survives the restart that finds the image present", async () => {
  const f = fixture({ present: true });
  f.agent.store.data.image_source = { version: RUN.version, tag: laneImageTag(RUN.version), source: "pulled" };
  await f.agent.ensureImage();
  assert.equal(f.agent.capacity().image_source, "pulled");
  const other = fixture({ present: true });
  other.agent.store.data.image_source = { version: "0.0.1", tag: laneImageTag("0.0.1"), source: "built" }; // another version: not this image
  await other.agent.ensureImage();
  assert.equal(other.agent.capacity().image_source, "present");
});

test("the router passes image_version and image_source beside engine_version in status() and the launch answer", async () => {
  const json = (b, status = 200) => ({ ok: status < 300, status, headers: new Headers(), json: async () => b, text: async () => JSON.stringify(b) });
  const caps = { h1: { version: RUN.version, image_version: RUN.version, image_source: "pulled", cpus_free: 8, mem_free_gb: 16 } };
  const fetchFn = async (url, init) => { const u = new URL(url); return u.pathname === "/capacity" ? json(caps[u.hostname]) : json({ id: JSON.parse(init.body).spec.id, state: "running" }, 201); };
  const router = createRouter({ state_dir: tmpDir("cs-imgtel-r-"), lane: { cpus: 2, mem_gb: 3 }, enroll_token: "e", forgedock_token: "fd", repo_root: process.cwd() }, { fetchFn, now: () => 5_000_000, log: quiet });
  router.store.data.agents.h1 = { url: "http://h1:7711", token: "t" };
  const st = await router.status();
  assert.equal(st.agents[0].engine_version, RUN.version);
  assert.equal(st.agents[0].image_version, RUN.version);
  assert.equal(st.agents[0].image_source, "pulled");
  const r = await router.launch(spec("r1"));
  assert.equal(r.status, 201);
  assert.equal(r.body.image_version, RUN.version);
  assert.equal(r.body.image_source, "pulled");
});
