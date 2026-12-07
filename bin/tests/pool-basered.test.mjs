// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6528: the router's per-sha base-probe verdict cache (GET/PUT /basered).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRouter } from "../pool/router.mjs";
import { routerHttp, routerVerdicts } from "../lean/basered-pool.mjs";
import { tmpDir } from "./_tmp.mjs";

const quiet = { info() {}, warn() {}, error() {} };
const SHA = "d".repeat(40), SHA2 = "e".repeat(40);

async function up(dir) {
  const router = createRouter({ state_dir: dir, lane: { cpus: 2, mem_gb: 3 }, enroll_token: "e", forgedock_token: "fd", repos: {} }, { log: quiet });
  const server = createServer(router.handle);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { router, server, endpoint: `http://127.0.0.1:${server.address().port}` };
}

test("verdict round-trips per exact sha; a different sha or bad token is a miss", async () => {
  const dir = tmpDir("cs-basered-router-");
  const { server, endpoint } = await up(dir);
  try {
    const v = routerVerdicts(routerHttp({ endpoint, token: "fd" }));
    const k = { repo: "o/r", base: "staging", sha: SHA };
    assert.equal(await v.get(k), null);
    await v.put(k, { red: true, sha: SHA, commands: ["g"], att: null, outputs: {} });
    assert.equal((await v.get(k)).red, true);
    assert.equal(await v.get({ ...k, sha: SHA2 }), null);
    assert.equal(await routerVerdicts(routerHttp({ endpoint, token: "bad" })).get(k), null);
    await v.put({ ...k, sha: SHA2 }, { red: false, sha: SHA }); // sha mismatch is rejected
    assert.equal(await v.get({ ...k, sha: SHA2 }), null);
  } finally { server.close(); }
});

test("the cache survives a router restart from its store and is bounded", async () => {
  const dir = tmpDir("cs-basered-router-");
  const a = await up(dir);
  const h = routerHttp({ endpoint: a.endpoint, token: "fd" });
  try {
    for (let i = 0; i < 70; i++) { const sha = i.toString(16).padStart(40, "0"); await h("PUT", `/basered?${new URLSearchParams({ repo: "o/r", base: "s", sha })}`, { verdict: { red: false, sha } }); }
    assert.ok(Object.keys(a.router.store.data.baseVerdicts).length <= 64);
  } finally { a.server.close(); }
  const b = await up(dir);
  try {
    const sha = (69).toString(16).padStart(40, "0");
    assert.equal((await routerVerdicts(routerHttp({ endpoint: b.endpoint, token: "fd" })).get({ repo: "o/r", base: "s", sha }))?.sha, sha);
  } finally { b.server.close(); }
});
