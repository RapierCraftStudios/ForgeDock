// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * #6995: `forgedock capture-pages`, a ready-made forge.yaml `pages.capture` command (contract: page-capture.mjs). It starts the repo's dev
 * server on a free local port, opens every route the engine asks for in the Chromium the lane image ships and writes `<slug>-<viewport>.png` files.
 *
 * It runs repo code, so it is confined: only inside a lane sandbox (IS_SANDBOX=1), the dev server and browser get an allowlisted environment
 * (no lane tokens, a throwaway HOME), and the browser resolves no host but the local one. The browser is driven over the DevTools protocol
 * with Node's own WebSocket, so neither ForgeDock nor the repo needs a Playwright package matching the image's browser build.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { routeSlug } from "./page-capture.mjs";

export const USAGE = `usage: forgedock capture-pages [--cwd <dir>] [--dev <command>] [--query <a=b&c=d>] [--param <name>=<value>]... [--allow <text>]... [--timeout <s>]
Screenshots the changed pages for the page gate; set it as forge.yaml \`pages.capture\`. Runs only inside a lane sandbox.
  --cwd      the web app's directory (default: .)
  --dev      dev server command; {port} is replaced (default: npx next dev -p {port})
  --query    query string added to every route, e.g. a fixture switch (seed=busy)
  --param    value of a dynamic segment: keyId=key-1 fills /keys/[keyId]
  --allow    part of a text that is not an error or empty state although it reads like one (any case)
  --timeout  seconds for the whole run (default 600)
Reads FORGE_PAGE_ROUTES, FORGE_PAGE_VIEWPORTS and FORGE_CAPTURE_DIR, which the engine sets.`;

const MAX_HEIGHT = 8000; // px: a longer page is cut, so one shot stays reviewable
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** argv + engine env -> options; throws an Error naming what is wrong. Pure. */
export function parseCaptureArgs(argv, env = {}) {
  const o = { cwd: ".", dev: "npx next dev -p {port}", query: "", params: {}, allow: [], timeoutS: 600 };
  for (let i = 0; i < argv.length; i++) {
    const m = /^--(cwd|dev|query|param|allow|timeout)(?:=([\s\S]*))?$/.exec(argv[i]);
    if (!m) throw new Error(`unknown argument ${argv[i]}`);
    const v = m[2] ?? argv[++i];
    if (!v) throw new Error(`--${m[1]} needs a value`);
    if (m[1] === "param") {
      const eq = v.indexOf("=");
      if (eq < 1 || eq === v.length - 1) throw new Error(`--param needs name=value, got ${v}`);
      o.params[v.slice(0, eq)] = v.slice(eq + 1);
    } else if (m[1] === "allow") o.allow.push(v);
    else if (m[1] === "timeout") {
      o.timeoutS = Number(v);
      if (!(o.timeoutS > 0)) throw new Error("--timeout needs a number of seconds");
    } else o[m[1]] = m[1] === "query" ? v.replace(/^\?/, "") : v;
  }
  o.routes = String(env.FORGE_PAGE_ROUTES ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  o.viewports = String(env.FORGE_PAGE_VIEWPORTS ?? "").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0);
  o.dir = env.FORGE_CAPTURE_DIR ?? "";
  if (!o.routes.length || !o.viewports.length || !o.dir) throw new Error("FORGE_PAGE_ROUTES, FORGE_PAGE_VIEWPORTS and FORGE_CAPTURE_DIR must be set (the engine sets them for pages.capture)");
  return o;
}

/** The path to open for a route: dynamic segments filled from `params` (an optional catch-all without a value is dropped). Pure. */
export function routePath(route, params = {}) {
  const missing = [];
  const segs = route.split("/").map((s) => {
    const m = /^\[(\[)?(?:\.\.\.)?([^\]]+)\]\]?$/.exec(s);
    if (!m) return s;
    if (Object.hasOwn(params, m[2])) return params[m[2]].split("/").map(encodeURIComponent).join("/");
    if (!m[1]) missing.push(m[2]);
    return null;
  }).filter((s) => s !== null);
  if (missing.length) throw new Error(`${route}: no value for [${missing.join("], [")}]; add ${missing.map((n) => `--param ${n}=<value>`).join(" ")} to pages.capture`);
  return segs.join("/") || "/";
}

const ENV_KEEP = /^(?:PATH|LANG|LC_\w+|TZ|TMPDIR|SHELL|NODE_OPTIONS|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|npm_config_(?:cache|registry)|(?:https?|no)_proxy)$/i;
/** The only environment repo code and the browser see: no lane, model or GitHub credentials. Pure. */
export function captureEnv(env, home) {
  return { ...Object.fromEntries(Object.entries(env).filter(([k]) => ENV_KEEP.test(k))), HOME: home, NEXT_TELEMETRY_DISABLED: "1", BROWSER: "none" };
}

/** The newest Chromium under PLAYWRIGHT_BROWSERS_PATH (headless shell first), else null. */
export function findChromium(root, { list = readdirSync, exists = existsSync } = {}) {
  if (!root) return null;
  let names;
  try { names = list(root); } catch { return null; }
  const rev = (n) => Number(n.split("-").pop()) || 0;
  for (const [prefix, files] of [["chromium_headless_shell-", ["chrome-linux/headless_shell", "chrome-headless-shell-linux64/chrome-headless-shell"]], ["chromium-", ["chrome-linux/chrome", "chrome-linux64/chrome"]]]) {
    for (const n of names.filter((x) => x.startsWith(prefix)).sort((a, b) => rev(b) - rev(a))) for (const f of files) if (exists(join(root, n, f))) return join(root, n, f);
  }
  return null;
}

export const chromiumArgs = (profile) => [
  "--headless=new", "--no-sandbox" /* the lane runs as root in its own container */, "--disable-dev-shm-usage", "--disable-gpu", "--hide-scrollbars", "--mute-audio",
  "--no-first-run", "--disable-background-networking", "--disable-component-update", "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost , EXCLUDE 127.0.0.1",
  `--user-data-dir=${profile}`, "--remote-debugging-port=0", "about:blank",
];

/** Why a rendered page is not evidence, or null. `state`: {status, path, overlay}. A login redirect must never pass as the page. Pure. */
export function pageProblem(want, state) {
  if (state.status >= 400) return `${want}: the dev server answered HTTP ${state.status}`;
  const norm = (p) => decodeURI(p).replace(/\/+$/, "") || "/";
  if (norm(state.path) !== norm(want)) return `${want}: redirected to ${state.path}, so the page itself was not rendered`;
  if (state.overlay) return `${want}: the dev server shows an error: ${state.overlay}`;
  return null;
}

const ERROR_TEXT = [
  /^(?:sorry,? )?(?:we )?(?:couldn't|could not|can't|cannot|unable to|failed to) (?:load|fetch|verify|reach|connect|get|retrieve|show|display|find|open|refresh|read)\b/i,
  /\b(?:couldn't|could not|can't|cannot|failed to) be (?:loaded|fetched|verified|reached|retrieved|displayed|found)\b/i,
  /\bsomething went wrong\b|\b(?:an|unexpected) error (?:has )?occurred\b|^application error\b|^internal server error\b|\bpage (?:could not be|not) found\b|^try again\b/i,
  /^.{0,40}\bunavailable\.?$/i,
];
const EMPTY_TEXT = [/^no .{1,50} (?:yet|found|available|to (?:show|display))\b/i, /^nothing (?:here|to show|to see|yet)\b/i, /^you (?:have no|haven't|don't have any)\b/i];
/**
 * Why the rendered content is not the real page, or null: an error, empty or loading state is a valid 200 page but no visual evidence.
 * `seen` is what PROBE returns: {alerts, texts, main: the main region's texts, blank, busy}. `allow`: parts of texts that are fine (plain text, any case). Pure.
 */
export function stateProblem(seen, allow = []) {
  const norm = (t) => t.replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, " ").trim(), fine = allow.map((a) => norm(a).toLowerCase()).filter(Boolean);
  const clean = (l) => (l ?? []).map(norm).filter((t) => t && !fine.some((a) => t.toLowerCase().includes(a)));
  const quote = (t) => `"${t.slice(0, 100)}"`, hit = (l, res) => l.find((t) => t.length <= 160 && res.some((x) => x.test(t)));
  const err = clean(seen.alerts)[0] ?? hit(clean(seen.texts), ERROR_TEXT);
  if (err) return `shows an error state: ${quote(err)}`;
  const empty = hit(clean(seen.main), EMPTY_TEXT);
  if (empty) return `shows an empty state: ${quote(empty)}`;
  if (seen.blank) return "shows an empty state: the main content is blank";
  return seen.busy ? "still shows a loading state after 20s" : null;
}

/** Minimal DevTools client: send(method, params, sessionId) and once(event, sessionId). */
export async function connectCdp(url, { WS = globalThis.WebSocket } = {}) {
  const ws = new WS(url), pending = new Map(), waiters = new Set(), listeners = new Set();
  let id = 0;
  await new Promise((ok, no) => { ws.addEventListener("open", ok, { once: true }); ws.addEventListener("error", () => no(new Error("cannot reach the browser")), { once: true }); });
  ws.addEventListener("close", () => { for (const p of [...pending.values(), ...waiters]) p.no(new Error("the browser closed (out of memory?)")); pending.clear(); waiters.clear(); });
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data);
    if (m.id) { const p = pending.get(m.id); pending.delete(m.id); if (m.error) p?.no(new Error(m.error.message)); else p?.ok(m.result); return; }
    for (const l of listeners) l(m);
    for (const w of [...waiters]) if (w.method === m.method && w.sessionId === m.sessionId) { waiters.delete(w); w.ok(m.params); }
  });
  return {
    send: (method, params = {}, sessionId) => new Promise((ok, no) => { pending.set(++id, { ok, no }); ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); }),
    once: (method, sessionId) => new Promise((ok, no) => waiters.add({ method, sessionId, ok, no })),
    on: (fn) => listeners.add(fn),
    close: () => ws.close(),
  };
}

/** In the page: the inner boxes that scroll the main content (an app shell pinned to the viewport height); a sidebar or menu is narrower. */
const SCROLLERS = `[...document.querySelectorAll("body *")].filter((e) => e.clientWidth >= innerWidth / 2 && e.clientHeight >= innerHeight / 2 && e.scrollHeight > e.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(e).overflowY))`;
/** In the page: scroll through (lazy panels load), then wait (20 s cap) until nothing is marked busy and fonts are ready. */
const SETTLE = `(async () => {
  const nap = (ms) => new Promise((r) => setTimeout(r, ms));
  const boxes = [document.scrollingElement, ...${SCROLLERS}];
  for (const b of boxes) { for (let y = 0; y < Math.min(b.scrollHeight, ${MAX_HEIGHT}); y += 500) { b.scrollTop = y; await nap(60); } b.scrollTop = 0; }
  const busy = () => [...document.querySelectorAll('[aria-busy="true"], [data-skeleton]')].some((e) => e.getClientRects().length);
  for (let i = 0; i < 80 && busy(); i++) await nap(250);
  await document.fonts.ready; await nap(500);
  return busy();
})()`;
/**
 * In the page (#7066): `content-visibility: auto` leaves off-screen sections undrawn, so a full-page shot shows them blank. Force every such element
 * visible (inline, so it beats the page's own !important rules), then wait for the next frame, 1 s at most. `hidden` stays: the reader does not see it either.
 */
const DRAW_ALL = `(async () => {
  for (const e of document.querySelectorAll("*")) if (getComputedStyle(e).contentVisibility === "auto") {
    e.style.setProperty("content-visibility", "visible", "important"); e.style.setProperty("contain-intrinsic-size", "auto none", "important");
  }
  await Promise.race([new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))), new Promise((r) => setTimeout(r, 1000))]);
})()`;
const OVERLAY = `(() => { for (const p of document.querySelectorAll("nextjs-portal")) { const d = p.shadowRoot?.querySelector("[data-nextjs-dialog]"); if (d) return d.textContent.trim().slice(0, 200) || "error overlay"; } return document.querySelector("vite-error-overlay") ? "vite error overlay" : ""; })()`;

/** In the page: the visible text of each element (own text nodes only, code samples skipped), alerts apart, for stateProblem. */
const PROBE = `(() => {
  const seen = (e) => { const r = e.getBoundingClientRect(); return r.width > 1 && r.height > 1 && e.checkVisibility({ visibilityProperty: true, opacityProperty: true }); };
  const texts = (root) => [...root.querySelectorAll("*")].filter((e) => !e.closest("pre, code, script, style, noscript"))
    .map((e) => [e, [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.data).join(" ").trim()]).filter(([e, t]) => t && seen(e)).map(([, t]) => t.slice(0, 200));
  const main = document.querySelector("main, [role=main]") ?? document.body, inMain = texts(main);
  return { alerts: [...document.querySelectorAll("[role=alert]")].filter(seen).map((e) => e.innerText.slice(0, 200)), texts: texts(document.body), main: inMain,
    blank: !inMain.length && ![...main.querySelectorAll("img, svg, canvas, video, input")].some(seen) };
})()`;

/** One screenshot in its own browser context; resolves the PNG, throws when the page is not evidence. */
export async function shoot(cdp, { url, width, allow = [] }) {
  const { browserContextId } = await cdp.send("Target.createBrowserContext");
  try {
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank", browserContextId });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const send = (m, p) => cdp.send(m, p, sessionId), mobile = width < 768, height = mobile ? 844 : 900;
    const evaluate = async (expression) => (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result?.value;
    await Promise.all([send("Page.enable"), send("Network.enable"), send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile })]);
    let status = 0;
    const loaded = cdp.once("Page.loadEventFired", sessionId);
    cdp.on((m) => { if (m.sessionId === sessionId && m.method === "Network.responseReceived" && m.params.type === "Document" && m.params.requestId === m.params.loaderId) status = m.params.response.status; });
    const nav = await send("Page.navigate", { url });
    if (nav.errorText) { loaded.catch(() => {}); throw new Error(`${url}: ${nav.errorText}`); }
    await loaded;
    await evaluate(SETTLE);
    if (await evaluate(`!!document.querySelector('[aria-modal="true"], dialog[open]')`)) { // a dialog that opens on load covers the page
      for (const type of ["keyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await sleep(500);
    }
    const busy = await evaluate(SETTLE);
    const want = new URL(url).pathname, problem = pageProblem(want, { status, path: await evaluate("location.pathname"), overlay: await evaluate(OVERLAY) });
    if (problem) throw new Error(problem);
    const state = stateProblem({ ...(await evaluate(PROBE)), busy }, allow);
    if (state) throw new Error(`${want} at ${width}px ${state}`);
    await evaluate(`document.querySelectorAll("nextjs-portal").forEach((e) => { e.style.display = "none"; })`); // the dev badge covers page content
    await evaluate(DRAW_ALL);
    // a full-page shot sees only the document's height: grow the viewport until inner scrollers show all their content
    for (let i = 0, h = height; i < 3 && h < MAX_HEIGHT; i++) {
      const extra = await evaluate(`Math.max(0, ...${SCROLLERS}.map((e) => e.scrollHeight - e.clientHeight))`);
      if (!extra) break;
      h = Math.min(MAX_HEIGHT, h + extra);
      await send("Emulation.setDeviceMetricsOverride", { width, height: h, deviceScaleFactor: 1, mobile });
      await sleep(500);
    }
    const { cssContentSize } = await send("Page.getLayoutMetrics");
    const clip = { x: 0, y: 0, width, height: Math.min(MAX_HEIGHT, Math.max(height, Math.ceil(cssContentSize.height))), scale: 1 };
    const { data } = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip });
    return Buffer.from(data, "base64");
  } finally { await cdp.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {}); }
}

const freePort = () => new Promise((ok, no) => { const s = createServer(); s.on("error", no); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => ok(port)); }); });

/** The CLI. Resolves the exit code: 0 all shots written, 1 capture failed, 2 usage or not in a sandbox. */
export async function capturePagesFromCli(argv, { env = process.env, log = console.log, error = console.error, browser = findChromium(env.PLAYWRIGHT_BROWSERS_PATH) } = {}) {
  if (argv.includes("--help") || argv.includes("-h")) { log(USAGE); return 0; }
  if (env.IS_SANDBOX !== "1") { error("capture-pages runs repo code and a browser, so it only runs inside a lane sandbox (IS_SANDBOX=1)"); return 2; }
  let o;
  const targets = [], refused = []; // every page is tried, so one run reports all that is wrong
  try { o = parseCaptureArgs(argv, env); } catch (e) { error(`capture-pages: ${e.message}`); return 2; }
  for (const route of o.routes) try { targets.push({ route, path: routePath(route, o.params) }); } catch (e) { refused.push(e.message); }
  if (!targets.length) { error(`capture-pages: ${refused.join("; ")}`); return 2; }
  if (!browser) { error("capture-pages: no Chromium under PLAYWRIGHT_BROWSERS_PATH; the ForgeDock lane image ships one"); return 1; }
  const home = mkdtempSync(join(tmpdir(), "forge-capture-")), kids = [], childEnv = captureEnv(env, home), t0 = Date.now(), took = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
  let devTail = "", cdp = null, timer;
  const start = (cmd, args, opts) => { // own process group: the dev server's workers go down with it
    const c = spawn(cmd, args, { env: childEnv, detached: true, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], ...opts });
    c.on("error", () => {});
    kids.push(c);
    return c;
  };
  const stop = () => { for (const c of kids) { try { process.kill(-c.pid, "SIGKILL"); } catch { /* gone */ } } try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* sandbox is disposable */ } };
  const onSignal = () => { stop(); process.exit(143); };
  process.once("SIGTERM", onSignal); process.once("SIGINT", onSignal);
  const work = async () => {
    const port = await freePort(), origin = `http://localhost:${port}`;
    const dev = start("bash", ["-c", o.dev.replaceAll("{port}", String(port))], { cwd: resolve(o.cwd), env: { ...childEnv, PORT: String(port) } });
    for (const s of [dev.stdout, dev.stderr]) s.on("data", (d) => { devTail = (devTail + d).slice(-1500); });
    const profile = join(home, "chromium");
    const chrome = start(browser, chromiumArgs(profile));
    chrome.stdout.resume(); chrome.stderr.resume();
    for (;;) { // any HTTP answer means the server is up; the route's own status is judged when it is shot
      if (dev.exitCode !== null || dev.signalCode) throw new Error("the dev server exited before it answered");
      try { await fetch(`${origin}/favicon.ico`, { redirect: "manual", signal: AbortSignal.timeout(60000) }); break; } catch { await sleep(300); }
    }
    log(`dev server up after ${took()}`);
    const portFile = join(profile, "DevToolsActivePort");
    while (!existsSync(portFile) || readFileSync(portFile, "utf8").split("\n").length < 2) {
      if (chrome.exitCode !== null || chrome.signalCode) throw new Error("the browser exited at start");
      await sleep(100);
    }
    const [dport, dpath] = readFileSync(portFile, "utf8").trim().split("\n");
    cdp = await connectCdp(`ws://127.0.0.1:${dport}${dpath}`);
    mkdirSync(o.dir, { recursive: true });
    for (const { route, path } of targets) for (const width of o.viewports) {
      let png;
      try { png = await shoot(cdp, { url: `${origin}${path}${o.query ? `?${o.query}` : ""}`, width, allow: o.allow }); } catch (e) { refused.push(e.message); continue; }
      writeFileSync(join(o.dir, `${routeSlug(route)}-${width}.png`), png);
      log(`${path} at ${width}px: ${png.length} bytes after ${took()}`);
    }
  };
  try {
    await Promise.race([work(), new Promise((_, no) => { timer = setTimeout(() => no(new Error(`not done after ${o.timeoutS}s${refused.length ? ` (${refused.join("; ")})` : ""}`)), o.timeoutS * 1000); })]);
    if (refused.length) { error(`capture-pages: ${refused.join("; ")}`); return 1; }
    return 0;
  } catch (e) {
    // the engine keeps the last 3 lines of the output as the park reason, so the cause goes last
    if (devTail.trim()) error(`dev server output:\n${devTail.trim()}`);
    error(`capture-pages: ${e.message}`);
    return 1;
  } finally { clearTimeout(timer); try { cdp?.close(); } catch { /* closed */ } stop(); process.off("SIGTERM", onSignal); process.off("SIGINT", onSignal); }
}
