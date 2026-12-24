import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { captureVisualCheck, routeSlug, visualMarkdown } from "./page-capture.mjs";

const cfg = { capture: "pw-shots", viewports: [390, 1440] };
const big = Buffer.alloc(5000, 1);
const mk = (files, rc = 0) => {
  const calls = [];
  return { calls, run: async (a) => { calls.push(a); return { rc, output: "boom" }; }, read: (p) => files[p.split("/").pop()] ?? null, publish: async (fs) => Object.fromEntries(fs.map((f) => [f.name, `https://x/${f.name}`])) };
};

describe("page-capture (#5770)", () => {
  it("slugs routes", () => {
    assert.equal(routeSlug("/"), "home");
    assert.equal(routeSlug("/site/removal"), "site-removal");
  });
  it("captures every route x viewport, publishes and renders markdown", async () => {
    const m = mk({ "bot-390.png": big, "bot-1440.png": big });
    const c = await captureVisualCheck({ cfg, routes: ["/bot"], dir: "/d", ...m });
    assert.deepEqual(c.errors, []);
    assert.deepEqual(c.screenshots, ["https://x/bot-390.png", "https://x/bot-1440.png"]);
    assert.match(m.calls[0].env.FORGE_PAGE_ROUTES, /\/bot/);
    assert.match(visualMarkdown(c), /## Visual check[\s\S]*\[390px\]\(https:\/\/x\/bot-390\.png\)/);
  });
  it("reports a missing render, a blank page, a failing command and a failed upload as errors", async () => {
    const miss = await captureVisualCheck({ cfg, routes: ["/bot"], dir: "/d", ...mk({ "bot-390.png": big }) });
    assert.match(miss.errors[0].error, /render error/);
    const blank = await captureVisualCheck({ cfg, routes: ["/bot"], dir: "/d", ...mk({ "bot-390.png": Buffer.alloc(10), "bot-1440.png": big }) });
    assert.match(blank.errors[0].error, /blank page/);
    const rc = await captureVisualCheck({ cfg, routes: ["/bot"], dir: "/d", ...mk({}, 1) });
    assert.match(rc.errors[0].error, /exited 1/);
    const up = await captureVisualCheck({ cfg, routes: ["/bot"], dir: "/d", ...mk({ "bot-390.png": big, "bot-1440.png": big }), publish: async () => { throw new Error("no push"); } });
    assert.match(up.errors[0].error, /upload.*no push/);
    assert.equal(visualMarkdown(up), "");
  });
  it("#7055: a sampled route that cannot render is reported while another renders; a must route or a total failure still fails", async () => {
    const rows = (must) => [{ route: "/", why: "under app/layout.tsx", must }, { route: "/x", why: "under app/layout.tsx", must: false }];
    const home = { "home-390.png": big, "home-1440.png": big }, part = { ...home, "x-390.png": big };
    for (const rc of [0, 1]) for (const must of [true, false]) {
      const c = await captureVisualCheck({ cfg, routes: rows(must), dir: "/d", ...mk(part, rc) });
      assert.deepEqual([c.errors, c.rows.map((r) => r.route), [...new Set(c.skipped.map((x) => x.route))], c.sampled], [[], ["/"], ["/x"], !must]);
      assert.deepEqual(c.screenshots, ["https://x/home-390.png", "https://x/home-1440.png"], "a route with one width missing is not evidence");
      assert.match(visualMarkdown(c), /under app\/layout\.tsx \|[\s\S]*not rendered here: `\/x`/);
    }
    const all = { ...home, "x-390.png": big, "x-1440.png": big };
    for (const [files, rc, must] of [[{ "x-390.png": big, "x-1440.png": big }, 0, true], [{ "x-390.png": big, "x-1440.png": big }, 1, true], [{}, 0, false], [{}, 1, false], [all, 1, false]]) {
      const c = await captureVisualCheck({ cfg, routes: rows(must), dir: "/d", ...mk(files, rc) });
      assert.ok(c.errors.length, JSON.stringify([Object.keys(files), rc, must]));
      assert.deepEqual([c.screenshots, c.skipped], [[], []]);
    }
  });
  it("is inert without pages.capture", async () => {
    assert.deepEqual((await captureVisualCheck({ cfg: { viewports: [390] }, routes: ["/a"], dir: "/d", ...mk({}) })).errors, []);
  });
});
