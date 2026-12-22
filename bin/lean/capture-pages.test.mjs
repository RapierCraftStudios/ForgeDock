// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureEnv, capturePagesFromCli, chromiumArgs, findChromium, pageProblem, parseCaptureArgs, routePath } from "./capture-pages.mjs";
import { routeSlug } from "./page-capture.mjs";

const ENV = { FORGE_PAGE_ROUTES: "/dash,/dash/keys/[keyId]", FORGE_PAGE_VIEWPORTS: "390,1440", FORGE_CAPTURE_DIR: "/d" };
const run = async (argv, opts) => { const out = [], err = []; const rc = await capturePagesFromCli(argv, { log: (x) => out.push(x), error: (x) => err.push(x), ...opts }); return { rc, out: out.join("\n"), err: err.join("\n") }; };

describe("#6995 capture-pages options", () => {
  it("reads the flags and the engine's variables", () => {
    const o = parseCaptureArgs(["--cwd", "web", "--query=?seed=busy", "--param", "keyId=a=b", "--timeout", "90"], ENV);
    assert.deepEqual([o.cwd, o.query, o.params, o.timeoutS, o.routes, o.viewports, o.dir], ["web", "seed=busy", { keyId: "a=b" }, 90, ["/dash", "/dash/keys/[keyId]"], [390, 1440], "/d"]);
  });
  it("names a bad flag and missing engine variables", () => {
    assert.throws(() => parseCaptureArgs(["--nope"], ENV), /unknown argument --nope/);
    assert.throws(() => parseCaptureArgs(["--param", "x"], ENV), /name=value/);
    assert.throws(() => parseCaptureArgs([], {}), /FORGE_PAGE_ROUTES/);
  });
  it("fills dynamic segments, drops an empty optional catch-all and names a missing value", () => {
    assert.equal(routePath("/keys/[keyId]", { keyId: "a b" }), "/keys/a%20b");
    assert.equal(routePath("/docs/[...slug]", { slug: "a/b" }), "/docs/a/b");
    assert.equal(routePath("/docs/[[...slug]]"), "/docs");
    assert.equal(routePath("/"), "/");
    assert.throws(() => routePath("/keys/[keyId]"), /--param keyId=<value>/);
  });
});

describe("#6995 capture-pages confinement", () => {
  it("refuses to run outside a lane sandbox", async () => {
    const r = await run([], { env: ENV, browser: "/bin/true" });
    assert.equal(r.rc, 2);
    assert.match(r.err, /only runs inside a lane sandbox/);
  });
  it("passes no credentials to the app or the browser", () => {
    const e = captureEnv({ PATH: "/bin", HOME: "/root", GH_TOKEN: "x", GITHUB_TOKEN: "x", ANTHROPIC_API_KEY: "x", CLAUDE_CODE_OAUTH_TOKEN: "x", DATABASE_URL: "x", npm_config_cache: "/c" }, "/tmp/h");
    assert.deepEqual(Object.keys(e).sort(), ["BROWSER", "HOME", "NEXT_TELEMETRY_DISABLED", "PATH", "npm_config_cache"]);
    assert.equal(e.HOME, "/tmp/h");
  });
  it("lets the browser resolve only the local host", () => assert.ok(chromiumArgs("/p").includes("--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost , EXCLUDE 127.0.0.1")));
});

describe("#6995 capture-pages evidence", () => {
  it("rejects an HTTP error, a redirect and an error overlay", () => {
    assert.equal(pageProblem("/a", { status: 200, path: "/a/", overlay: "" }), null);
    assert.match(pageProblem("/a", { status: 500, path: "/a" }), /HTTP 500/);
    assert.match(pageProblem("/a", { status: 200, path: "/login" }), /redirected to \/login/);
    assert.match(pageProblem("/a", { status: 200, path: "/a", overlay: "Boom" }), /shows an error: Boom/);
  });
  it("picks the newest headless shell, then Chromium", () => {
    const exists = () => true;
    assert.equal(findChromium("/b", { list: () => ["chromium-9", "chromium_headless_shell-9", "chromium_headless_shell-10"], exists }), "/b/chromium_headless_shell-10/chrome-linux/headless_shell");
    assert.equal(findChromium("/b", { list: () => ["chromium-9", "ffmpeg-1"], exists }), "/b/chromium-9/chrome-linux/chrome");
    assert.equal(findChromium(undefined), null);
  });

  const browser = findChromium(process.env.PLAYWRIGHT_BROWSERS_PATH) ?? ["/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => existsSync(p));
  it("renders real pages at each width, and a login redirect fails with the cause last", { skip: browser ? false : "no Chrome on this host", timeout: 90000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "capture-pages-test-"));
    try {
      writeFileSync(join(dir, "server.mjs"), `import { createServer } from "node:http";
        createServer((q, r) => {
          if (q.url.startsWith("/private")) { r.writeHead(302, { location: "/login" }); return r.end(); }
          r.writeHead(q.url === "/favicon.ico" ? 404 : 200, { "content-type": "text/html" });
          r.end("<meta name=viewport content='width=device-width'><body style='margin:0;background:linear-gradient(red,blue);height:1500px'><h1 style='margin:0'>" + q.url + (process.env.GH_TOKEN ?? "") + "</h1></body>");
        }).listen(Number(process.argv[2]));`);
      const env = { PATH: process.env.PATH, IS_SANDBOX: "1", GH_TOKEN: "secret", FORGE_PAGE_ROUTES: "/dash/[id]", FORGE_PAGE_VIEWPORTS: "390,1440", FORGE_CAPTURE_DIR: join(dir, "out") };
      const args = ["--cwd", dir, "--dev", `${process.execPath} server.mjs {port}`, "--query", "seed=busy", "--param", "id=1", "--timeout", "60"];
      const ok = await run(args, { env, browser });
      assert.equal(ok.rc, 0, ok.err);
      for (const w of [390, 1440]) {
        const png = readFileSync(join(dir, "out", `${routeSlug("/dash/[id]")}-${w}.png`));
        assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [w, 1500]); // PNG header: width, full page height
      }
      const bad = await run(args, { env: { ...env, FORGE_PAGE_ROUTES: "/private" }, browser });
      assert.equal(bad.rc, 1);
      assert.match(bad.err.trim().split("\n").at(-1), /\/private: redirected to \/login/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
