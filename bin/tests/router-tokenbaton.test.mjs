// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// The pool router hands lanes the account tokenbaton picks (`tokenbaton --pick --json`), the same choice tokenbaton's own
// windows switch to; it ranks by itself only when tokenbaton cannot answer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createRouter, tokenbatonBin, tokenbatonPick, TB_PICK_CACHE_MS } from "../pool/router.mjs";
import { tmpDir } from "./_tmp.mjs";

const inS = (s) => Math.floor((Date.now() + s * 1000) / 1000);

/** A stand-in tokenbaton: prints `answer` (exit `rc`) and records each call's arguments and TOKENBATON_HOME. */
function fakeTokenbaton(dir) {
  const bin = join(dir, "tokenbaton"), calls = join(dir, "calls"), ans = join(dir, "answer");
  writeFileSync(bin, `#!/bin/sh\necho "$* | $TOKENBATON_HOME | \${TOKENBATON_SWITCH_AT:-}" >> "${calls}"\nread -r rc < "${ans}.rc"\ncat "${ans}"\nexit "$rc"\n`);
  chmodSync(bin, 0o755);
  const set = (answer, rc = 0) => { writeFileSync(ans, answer); writeFileSync(`${ans}.rc`, `${rc}\n`); };
  const seen = () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []);
  return { bin, set, seen };
}

/** A router over accounts {n: {validH, live}}, asking tokenbaton at `bin` (cfg.tokenbaton_bin). */
function tbRouter(accounts, { bin, clock = { t: Date.now() }, ceiling } = {}) {
  const dir = tmpDir("cs-tb-"), src = join(dir, "acc"), dirs = [], logs = { info: [], warn: [] };
  mkdirSync(src);
  for (const [n, a] of Object.entries(accounts)) {
    const d = join(dir, `.claude-${n}`); mkdirSync(d); dirs.push(d);
    writeFileSync(join(d, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: `tok-${n}`, refreshToken: "r", expiresAt: Date.now() + a.validH * 3600000 } }));
    if (a.live) writeFileSync(join(src, `live.${n}`), a.live);
  }
  const log = { info: (m) => logs.info.push(String(m)), warn: (m) => logs.warn.push(String(m)), error() {} };
  const r = createRouter({ state_dir: dir, enroll_token: "e", forgedock_token: "fd", claude_config_dirs: dirs, usage_source: src, tokenbaton_bin: bin, ...(ceiling ? { usage_ceiling_pct: ceiling } : {}) },
    { fetchFn: async () => new Response("{}"), log, now: () => clock.t });
  r.store.data.agents.a1 = { url: "http://a1:7711", token: "agent-secret" };
  const res = (resolve, json = true) => ({ writeHead(s, h) { this.s = s; this.h = h ?? {}; }, setHeader(k, v) { (this.h ??= {})[k.toLowerCase()] = v; }, end(b) { resolve({ status: this.s, headers: this.h ?? {}, body: json ? JSON.parse(String(b)) : b }); } });
  const get = () => new Promise((resolve) => r.handle({ method: "GET", url: "/agent/creds/claude", headers: { authorization: "Bearer agent-secret" }, socket: {} }, res(resolve)));
  const limited = (body) => new Promise((resolve) => {
    const buf = [Buffer.from(JSON.stringify(body))];
    r.handle({ method: "POST", url: "/agent/creds/claude/limited", headers: { authorization: "Bearer agent-secret" }, socket: {}, async *[Symbol.asyncIterator]() { yield* buf; } }, res(resolve));
  });
  return { get, limited, logs, src, clock };
}

const ACCTS = {
  1: { validH: 6, live: `10 ${inS(3600)} 99 ${inS(7200)} 0` },   // weekly 99%: full for both rankings
  2: { validH: 6, live: `30 ${inS(3600)} 20 ${inS(400000)} 0` },   // the router's own ranking takes it (lowest use)
  3: { validH: 6, live: `40 ${inS(3600)} 20 ${inS(400000)} 0` },
};

test("the router hands out the account tokenbaton picks, not its own ranking's, and asks with its usage dir", async () => {
  const tb = fakeTokenbaton(tmpDir("tb-")); tb.set('{"account":3,"usage":40}\n');
  const { get, logs, src } = tbRouter(ACCTS, { bin: tb.bin });
  const r = await get();
  assert.equal(r.status, 200);
  assert.equal(r.body.token, "tok-3");
  assert.equal(r.body.account, 3);
  assert.deepEqual(tb.seen(), [`--pick --json | ${src} |`]);
  assert.ok(logs.info.some((m) => /claude login selected: account=3 usage=40% \(tokenbaton\)/.test(m)));
  assert.ok(!logs.info.concat(logs.warn).join("\n").includes("tok-"), "the token is never logged");
});

test("accounts a lane reported limited and logins with under 30 minutes left are passed as --not; a router ceiling is tokenbaton's switch point", async () => {
  const tb = fakeTokenbaton(tmpDir("tb-")); tb.set('{"account":2,"usage":30}\n');
  const { get, limited, src } = tbRouter({ ...ACCTS, 4: { validH: 0.2 } }, { bin: tb.bin, ceiling: 90 });
  assert.equal((await get()).body.account, 2);
  assert.equal((await limited({ account: 2, reset_at: inS(3600) })).status, 200);
  tb.set('{"account":3,"usage":40}\n');
  const r = await get();
  assert.equal(r.body.token, "tok-3", "a new exclusion asks again at once (no cached answer)");
  assert.deepEqual(tb.seen(), [`--pick --json --not 4 | ${src} | 90`, `--pick --json --not 2,4 | ${src} | 90`]);
});

test("no account with room: a typed 429 at tokenbaton's next reset, never a token; with no reset known, a re-check in 15 minutes", async () => {
  const tb = fakeTokenbaton(tmpDir("tb-")); const reset = inS(5400);
  tb.set(`{"account":null,"next_reset":${reset}}\n`, 1);
  const { get, logs, clock } = tbRouter(ACCTS, { bin: tb.bin });
  const r = await get();
  assert.equal(r.status, 429);
  assert.equal(r.body.code, "rate_limited");
  assert.equal(r.body.reset_at, new Date(reset * 1000).toISOString());
  assert.equal(r.body.reason, `usage limit hit; resets at ${new Date(reset * 1000).toISOString()}`, "the text lanes defer on");
  assert.ok(Number(r.headers["retry-after"]) > 5000);
  assert.ok(logs.warn.some((m) => /tokenbaton finds no account with room/.test(m)));
  tb.set('{"account":null,"next_reset":0}\n', 1); clock.t += TB_PICK_CACHE_MS + 1000;
  const r2 = await get();
  assert.equal(r2.status, 429);
  const due = Date.parse(r2.body.reset_at) - clock.t;
  assert.ok(due > 14 * 60000 && due <= 15 * 60000, `re-check in 15 min (got ${due} ms)`);
});

test("one tokenbaton run serves a burst of lanes for 30 s", async () => {
  const tb = fakeTokenbaton(tmpDir("tb-")); tb.set('{"account":2,"usage":30}\n');
  const { get, clock } = tbRouter(ACCTS, { bin: tb.bin });
  for (let i = 0; i < 5; i++) assert.equal((await get()).body.account, 2);
  assert.equal(tb.seen().length, 1);
  clock.t += TB_PICK_CACHE_MS + 1;
  await get();
  assert.equal(tb.seen().length, 2);
});

test("tokenbaton that cannot answer (too old for --json, failing, picking an account with no usable login here): the router ranks by itself and says so", async () => {
  for (const [answer, rc, why] of [["2\n", 0, /no usable answer/], ["", 2, /--pick failed/], ['{"account":9,"usage":1}\n', 0, /no login here/]]) {
    const tb = fakeTokenbaton(tmpDir("tb-")); tb.set(answer, rc);
    const { get, logs } = tbRouter(ACCTS, { bin: tb.bin });
    const r = await get();
    assert.equal(r.status, 200);
    assert.equal(r.body.account, 2, "the router's own ranking (pickClaudeLogin)");
    assert.ok(logs.warn.some((m) => why.test(m)), `warned: ${why}`);
  }
  const { get, logs } = tbRouter(ACCTS, { bin: join(tmpDir("tb-"), "missing") });
  assert.equal((await get()).body.account, 2);
  assert.ok(logs.warn.some((m) => /--pick failed/.test(m)));
});

test("tokenbatonPick times out to null", async () => {
  const exec = () => Promise.reject(Object.assign(new Error("timeout"), { killed: true, code: null }));
  const warn = [];
  assert.equal(await tokenbatonPick("tb", [], { exec, log: { warn: (m) => warn.push(m) } }), null);
  assert.match(warn[0], /timed out/);
});

test("tokenbatonBin: router.json tokenbaton_bin, false to never; otherwise found only for the default ~/.claude-N logins", () => {
  const yes = () => true, no = () => false;
  assert.equal(tokenbatonBin({ tokenbaton_bin: "/x/tb" }, {}, no), "/x/tb");
  assert.equal(tokenbatonBin({ tokenbaton_bin: false }, { PATH: "/bin" }, yes), null);
  assert.equal(tokenbatonBin({ claude_config_dirs: ["/d"] }, { PATH: "/bin" }, yes), null, "custom login dirs may not be tokenbaton's numbering");
  assert.equal(tokenbatonBin({}, { PATH: "/a:/b" }, (p) => p === "/b/tokenbaton", "/h"), "/b/tokenbaton");
  assert.equal(tokenbatonBin({}, { PATH: "/a" }, (p) => p === "/h/.local/bin/tokenbaton", "/h"), "/h/.local/bin/tokenbaton", "a systemd unit's PATH often lacks ~/.local/bin");
  assert.equal(tokenbatonBin({}, { PATH: "/a", TOKENBATON_BIN: "/t/tb" }, (p) => p === "/t/tb", "/h"), "/t/tb");
  assert.equal(tokenbatonBin({}, { PATH: "/a" }, no, "/h"), null);
});
