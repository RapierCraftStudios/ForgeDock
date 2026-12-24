// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { captureEnv, capturePagesFromCli, chromiumArgs, findChromium, pageProblem, parseCaptureArgs, routePath, stateProblem } from "./capture-pages.mjs";
import { tmpDir } from "../tests/_tmp.mjs";
import { designFailures, visualParkNote } from "./design-gate.mjs";
import { captureVisualCheck, routeSlug } from "./page-capture.mjs";

const ENV = { FORGE_PAGE_ROUTES: "/dash,/dash/keys/[keyId]", FORGE_PAGE_VIEWPORTS: "390,1440", FORGE_CAPTURE_DIR: "/d" };
const run = async (argv, opts) => { const out = [], err = []; const rc = await capturePagesFromCli(argv, { log: (x) => out.push(x), error: (x) => err.push(x), ...opts }); return { rc, out: out.join("\n"), err: err.join("\n") }; };

/** The [r, g, b] of one pixel of a non-interlaced 8-bit RGB(A) PNG, as Chrome writes them. */
const pixel = (png, x, y) => {
  const w = png.readUInt32BE(16), bpp = png[25] === 6 ? 4 : 3, row = w * bpp, idat = [];
  assert.ok(png[24] === 8 && [2, 6].includes(png[25]) && png[28] === 0, "an 8-bit RGB(A) PNG");
  for (let p = 8; p < png.length; p += 12 + png.readUInt32BE(p)) if (png.toString("latin1", p + 4, p + 8) === "IDAT") idat.push(png.subarray(p + 8, p + 8 + png.readUInt32BE(p)));
  const raw = inflateSync(Buffer.concat(idat));
  let prev = Buffer.alloc(row);
  for (let r = 0; ; r++) {
    const at = r * (row + 1), type = raw[at], line = raw.subarray(at + 1, at + 1 + row);
    for (let i = 0; i < row; i++) {
      const a = i < bpp ? 0 : line[i - bpp], b = prev[i], c = i < bpp ? 0 : prev[i - bpp], pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
      line[i] += [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][type];
    }
    if (r === y) return [...line.subarray(x * bpp, x * bpp + 3)];
    prev = line;
  }
};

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
  it("#7055: names every dynamic route without a value; it stops only when no route can be opened", async () => {
    const env = { ...ENV, IS_SANDBOX: "1", FORGE_PAGE_ROUTES: "/a/[x],/b/[y]" };
    const none = await run([], { env, browser: null });
    assert.equal(none.rc, 2);
    assert.match(none.err, /--param x=<value>.*--param y=<value>/);
    assert.match((await run(["--param", "x=1"], { env, browser: null })).err, /no Chromium/);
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
  it("refuses error, empty, blank and loading states, and takes real content", () => {
    const st = (x, allow) => stateProblem({ alerts: [], texts: x.main ?? [], main: [], blank: false, busy: false, ...x }, allow);
    assert.match(st({ alerts: ["Couldn\u2019t verify your balance."] }), /error state: "Couldn't verify your balance\."/);
    for (const t of ["Balance unavailable", "Failed to load schedules", "Usage could not be loaded.", "Something went wrong. Try again.", "Page not found"]) assert.match(st({ main: [t] }), /error state/, t);
    for (const t of ["No jobs yet", "No results found", "Nothing here", "You haven't created a key"]) assert.match(st({ main: [t] }), /empty state/, t);
    assert.match(st({ blank: true }), /blank/);
    assert.match(st({ busy: true }), /loading state/);
    for (const t of ["Errors", "840 failed", "Error rate 3.4%", "No credit card required", "Retry"]) assert.equal(st({ main: [t] }), null, t);
    assert.equal(st({ alerts: ["Welcome offer ends soon"], main: ["No jobs yet"] }, ["welcome OFFER", "No jobs yet"]), null);
  });
  it("a refused page parks the lane with that reason, not a pass", async () => {
    const file = "app/billing/page.tsx", reason = "capture-pages: /billing at 390px shows an error state: \"Couldn't verify your balance.\"";
    const c = await captureVisualCheck({ cfg: { capture: "x", viewports: [390] }, routes: ["/billing"], dir: "/d", read: () => null, publish: async () => ({}), run: async () => ({ rc: 1, output: `${"noise ".repeat(200)}\n${reason}` }) });
    assert.deepEqual(c.screenshots, []);
    const failures = designFailures({ cfg: { gate: "advisory", routes: ["app/**/page.tsx"], exclude: [], viewports: [390], requireVisual: true }, files: [file], shots: c.screenshots, readFile: () => "" }).filter((f) => f.kind === "visual_screenshots_missing");
    assert.equal(failures.length, 1);
    const note = visualParkNote({ failures: [...failures, { kind: "page_visual_failed" }], capture: "x", captureErrors: c.errors, remote: true, branch: "b", viewports: [390] });
    assert.match(note, /Blocked only on screenshots/);
    assert.ok(note.includes("shows an error state: \"Couldn't verify your balance.\""), note);
  });
  it("picks the newest headless shell, then Chromium", () => {
    const exists = () => true;
    assert.equal(findChromium("/b", { list: () => ["chromium-9", "chromium_headless_shell-9", "chromium_headless_shell-10"], exists }), "/b/chromium_headless_shell-10/chrome-linux/headless_shell");
    assert.equal(findChromium("/b", { list: () => ["chromium-9", "ffmpeg-1"], exists }), "/b/chromium-9/chrome-linux/chrome");
    assert.equal(findChromium(undefined), null);
  });

  const browser = findChromium(process.env.PLAYWRIGHT_BROWSERS_PATH) ?? ["/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => existsSync(p));
  it("renders real pages at each width, and a login redirect fails with the cause last", { skip: browser ? false : "no Chrome on this host", timeout: 90000 }, async () => {
    const dir = tmpDir("capture-pages-test-");
      writeFileSync(join(dir, "server.mjs"), `import { createServer } from "node:http";
        createServer((q, r) => {
          if (q.url.startsWith("/private")) { r.writeHead(302, { location: "/login" }); return r.end(); }
          r.writeHead(q.url === "/favicon.ico" ? 404 : 200, { "content-type": "text/html; charset=utf-8" });
          if (q.url.startsWith("/broken")) return r.end("<main><h1>Billing</h1><div role=alert>Couldn\u2019t verify your balance. Try again to refresh billing.</div></main>");
          if (q.url.startsWith("/shell")) return r.end("<meta name=viewport content='width=device-width'><body style='margin:0;height:100vh;overflow:hidden'><main style='height:100%;overflow-y:auto'><div style='height:2000px'>Pinned shell</div></main></body>");
          if (q.url.startsWith("/empty")) return r.end("<main><h1>Jobs</h1><p>No jobs yet</p></main>");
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
      const shell = await run(args, { env: { ...env, FORGE_PAGE_ROUTES: "/shell", FORGE_PAGE_VIEWPORTS: "390" }, browser });
      assert.equal(shell.rc, 0, shell.err);
      assert.equal(readFileSync(join(dir, "out", "shell-390.png")).readUInt32BE(20), 2000, "content in an inner scroller is shown in full");
      const out = join(dir, "states");
      const states = await run(args, { env: { ...env, FORGE_PAGE_ROUTES: "/broken,/empty,/keys/[none],/dash/[id]", FORGE_PAGE_VIEWPORTS: "390", FORGE_CAPTURE_DIR: out }, browser });
      assert.equal(states.rc, 1);
      assert.match(states.err.trim().split("\n").at(-1), /\/keys\/\[none\]: no value for \[none\].*; \/broken at 390px shows an error state: "Couldn't verify your balance\..*; \/empty at 390px shows an empty state: "No jobs yet"$/);
      assert.deepEqual(["broken", "empty", routeSlug("/dash/[id]")].map((n) => existsSync(join(out, `${n}-390.png`))), [false, false, true]);
  });

  it("draws an off-screen content-visibility: auto section, and keeps hidden content hidden (#7066)", { skip: browser ? false : "no Chrome on this host", timeout: 90000 }, async () => {
    const dir = tmpDir("capture-pages-cv-"), out = join(dir, "out");
    writeFileSync(join(dir, "server.mjs"), `import { createServer } from "node:http";
      createServer((q, r) => {
        r.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        r.end("<meta name=viewport content='width=device-width'><style>body{margin:0} .closed{height:400px} section div{height:400px;background:rgb(0,128,0)} .faq{content-visibility:auto !important;contain:size;contain-intrinsic-size:auto 400px} .closed{content-visibility:hidden}</style>"
          + "<main><h1 style='margin:0;height:3000px'>Home</h1><section class=faq><div>FAQ</div></section><section class=closed><div>Closed answer</div></section></main>");
      }).listen(Number(process.argv[2]));`);
    const r = await run(["--cwd", dir, "--dev", `${process.execPath} server.mjs {port}`, "--timeout", "60"], { env: { PATH: process.env.PATH, IS_SANDBOX: "1", FORGE_PAGE_ROUTES: "/", FORGE_PAGE_VIEWPORTS: "390,1440", FORGE_CAPTURE_DIR: out }, browser });
    assert.equal(r.rc, 0, r.err);
    for (const w of [390, 1440]) {
      const png = readFileSync(join(out, `${routeSlug("/")}-${w}.png`));
      assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [w, 3800], "a size-contained section keeps its own height");
      assert.deepEqual(pixel(png, w / 2, 3200), [0, 128, 0], `the FAQ section is drawn at ${w}px`);
      assert.deepEqual(pixel(png, w / 2, 3600), [255, 255, 255], `closed content stays hidden at ${w}px`);
    }
  });
});
