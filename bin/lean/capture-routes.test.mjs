// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { captureRoutes, captureRoutesNote } from "./capture-routes.mjs";
import { designFailures, parseDesignConfig, visualParkNote } from "./design-gate.mjs";
import { routeSlug } from "./page-capture.mjs";
import { pageFailures, parsePagesConfig } from "./pagegate.mjs";

const REPO = {
  "web/tsconfig.json": '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}',
  "web/src/app/layout.tsx": 'import "./globals.css"; import { Nav } from "@/components/nav";',
  "web/src/app/globals.css": "", "web/src/app/reset.css": "",
  "web/src/app/page.tsx": 'import { Hero } from "../components/hero";',
  "web/src/app/(site)/about/page.tsx": "",
  "web/src/app/dashboard/layout.tsx": "",
  "web/src/app/dashboard/page.tsx": 'import { Card } from "@/components/ui";',
  "web/src/app/dashboard/jobs/page.tsx": "",
  "web/src/app/dashboard/jobs/[id]/page.tsx": 'const Chart = dynamic(() => import("@/components/chart"));',
  "web/src/app/old/page.tsx": 'import { Hero } from "@/components/hero"; export default function P() { redirect("/"); }',
  "web/src/app/admin/page.tsx": 'import { Hero } from "@/components/hero";',
  "web/src/components/nav.tsx": "", "web/src/components/hero.tsx": "", "web/src/components/orphan.tsx": "",
  "web/src/components/card.tsx": "", "web/src/components/chart.tsx": "", "web/src/components/ui/index.ts": 'export { Card } from "../card";',
  "web/src/components/hero.test.tsx": 'import "./hero";', "api/main.py": "",
};
const C = "web/src/components/", A = "web/src/app/";
const plan = (files, { pages = {}, design = null, tracked = Object.keys(REPO), repo = REPO } = {}) =>
  captureRoutes({ files, cfg: parsePagesConfig({ exclude: ["web/src/app/admin/**"], ...pages }, { hasAppPages: true }), design: parseDesignConfig(design), tracked, read: (p) => repo[p] ?? null });
const routes = (s) => s.routes.map((r) => r.route);

describe("capture routes: changed pages (#5770, #5793)", () => {
  it("a changed page is captured and must render; excluded, test and non-app files add nothing", () => {
    const s = plan([`${A}(site)/about/page.tsx`, `${A}admin/page.tsx`, `${A}about/page.test.tsx`, "api/main.py"]);
    assert.deepEqual([s.source, s.routes], ["changed", [{ route: "/about", why: `${A}(site)/about/page.tsx changed`, must: true }]]);
    assert.match(s.notes.join(), /not gated.*admin/);
  });
  it("changed pages are never cut by the cap; a design_only page and a noindex page the design gate names are captured", () => {
    assert.deepEqual(routes(plan([`${A}page.tsx`, `${A}dashboard/page.tsx`], { pages: { capture_max: 1, design_only: [`${A}dashboard/**`] } })).sort(), ["/", "/dashboard"]);
    const repo = { ...REPO, [`${A}(site)/about/page.tsx`]: "export const metadata = { robots: { index: false } }" };
    assert.deepEqual(routes(plan([`${A}(site)/about/page.tsx`], { repo })), []);
    assert.deepEqual(routes(plan([`${A}(site)/about/page.tsx`], { repo, design: { routes: [`${A}**/page.tsx`] } })), ["/about"]);
  });
});

describe("capture routes: shared layouts and components (#7055)", () => {
  it("a changed layout reaches the pages below it; the page beside a layout that design.routes names must render", () => {
    const s = plan([`${A}layout.tsx`, `${A}dashboard/layout.tsx`], { design: { routes: [`${A}**/layout.tsx`] } });
    assert.equal(s.source, "affected");
    assert.deepEqual(s.routes.filter((r) => r.must).map((r) => r.route).sort(), ["/", "/dashboard"]);
    assert.deepEqual(routes(s).sort(), ["/", "/about", "/dashboard", "/dashboard/jobs", "/dashboard/jobs/[id]"], "no excluded page and no redirect-only page");
    assert.match(s.notes.join(), /only redirects: .*old\/page\.tsx/);
    assert.ok(plan([`${A}dashboard/layout.tsx`]).routes.every((r) => !r.must && r.route.startsWith("/dashboard")), "without a design gate they are samples");
  });
  it("a component is followed through relative, alias, barrel and dynamic imports", () => {
    assert.deepEqual(plan([`${C}hero.tsx`]).routes, [{ route: "/", why: `imports ${C}hero.tsx`, must: false }]);
    assert.deepEqual(routes(plan([`${C}card.tsx`])), ["/dashboard"]);
    assert.deepEqual(routes(plan([`${C}chart.tsx`])), ["/dashboard/jobs/[id]"]);
  });
  it("a component or stylesheet used by a layout reaches the pages below that layout", () => {
    for (const f of [`${C}nav.tsx`, `${A}globals.css`]) {
      const s = plan([f]);
      assert.equal(routes(s)[0], "/");
      assert.ok(routes(s).includes("/about"));
      assert.match(s.routes[0].why, /^under web\/src\/app\/layout\.tsx, which imports /);
    }
  });
  it("the cap keeps one page per changed file first, prefers capture_routes and static routes, and names what it drops", () => {
    const s = plan([`${A}layout.tsx`, `${C}chart.tsx`], { pages: { capture_max: 2 } });
    assert.deepEqual(routes(s), ["/", "/dashboard/jobs/[id]"]);
    assert.deepEqual(s.dropped.sort(), ["/about", "/dashboard", "/dashboard/jobs"]);
    assert.match(captureRoutesNote(s, 2), /over pages\.capture_max 2, not captured: /);
    assert.deepEqual(routes(plan([`${A}layout.tsx`], { pages: { capture_max: 2, capture_routes: ["/dashboard/jobs"] } })), ["/", "/dashboard/jobs"]);
  });
  it("two changed files on one page are both accounted for", () => {
    const repo = { ...REPO, [`${A}page.tsx`]: 'import "../components/hero"; import "../components/orphan";' };
    assert.deepEqual(plan([`${C}hero.tsx`, `${C}orphan.tsx`], { repo }).notes.filter((n) => /no page found/.test(n)), []);
  });
});

describe("capture routes: fallback and logging (#7055)", () => {
  const pages = { capture_routes: ["/dashboard", "/"] };
  it("no page found: / plus pages.capture_routes, with the reason", () => {
    const s = plan([`${C}orphan.tsx`], { pages });
    assert.deepEqual([s.source, routes(s)], ["fallback", ["/", "/dashboard"]]);
    assert.match(captureRoutesNote(s, 6), /\/dashboard \(fallback: .*no page found through imports: web\/src\/components\/orphan\.tsx/);
    assert.deepEqual(routes(plan([`${C}orphan.tsx`])), ["/"], "/ alone when none are configured");
  });
  it("another framework, a deleted page and an unreadable file list get the fallback set too", () => {
    assert.equal(plan(["src/routes/+page.svelte"], { pages, tracked: ["src/routes/+page.svelte"] }).source, "fallback");
    const s = plan([`${A}gone/page.tsx`], { pages });
    assert.deepEqual([s.source, routes(s)], ["fallback", ["/", "/dashboard"]]);
    assert.match(s.notes.join(), /deleted: .*gone/);
    assert.equal(plan([`${C}hero.tsx`], { pages, tracked: [] }).source, "fallback");
  });
  it("a diff that renders nothing captures nothing and says so", () => {
    const s = plan(["api/main.py", `${C}hero.test.tsx`], { pages });
    assert.deepEqual([s.source, s.routes], ["none", []]);
    assert.match(captureRoutesNote(s, 6), /no route captured\. no changed file renders a page/);
  });
});

describe("a capture is evidence only for the page it shows (#7064)", () => {
  const VUE = "src/pages/pricing.vue", N = "web/src/app/(site)/about/page.tsx";
  const design = { gate: "advisory", routes: ["src/pages/**", `${A}**/page.tsx`, `${A}**/layout.tsx`, `${C}**`] };
  const cfg = parsePagesConfig({ routes: ["src/pages/**/*.vue"], require: ["design"], capture: "x" }, { hasAppPages: true });
  // plan the routes, render them all, then judge both gates the way the lane does
  const judge = async (files, { tracked = [...Object.keys(REPO), VUE], shots = [], drop = [], max = 6, repo = REPO } = {}) => {
    const dcfg = parseDesignConfig(design), scope = captureRoutes({ files, cfg: { ...cfg, exclude: [`${A}admin/**`], capture_max: max }, design: dcfg, tracked, read: (p) => repo[p] ?? null });
    const rows = scope.routes.filter((r) => !drop.includes(r.route)).map(({ route, why }) => ({ route, why, urls: { 390: `https://x/${routeSlug(route)}-390.png`, 1440: `https://x/${routeSlug(route)}-1440.png` } }));
    const captures = { rows, screenshots: rows.flatMap((r) => Object.values(r.urls)), errors: [], skipped: [], sampled: true, shows: scope.shows, deleted: scope.deleted };
    const page = await pageFailures({ cfg, files, added: [], designApproved: true, result: { page_gate: { screenshots: shots } }, captures });
    return { scope, rows: [...page, ...designFailures({ cfg: dcfg, files, added: [], shots, captures })].filter((r) => /visual/.test(r.kind)) };
  };
  it("the fallback / does not pass a changed non-Next page, and the refusal says why", async () => {
    const { scope, rows } = await judge([VUE], { tracked: [VUE] });
    assert.deepEqual([scope.source, routes(scope)], ["fallback", ["/"]]);
    assert.deepEqual(rows.map((r) => r.kind), ["page_visual_missing", "visual_screenshots_missing"]);
    for (const r of rows) assert.match(r.detail, /the engine captured \/, which does not show src\/pages\/pricing\.vue \(its route could not be determined\)/);
    assert.match(captureRoutesNote(scope, 6), /route unknown, so no engine capture counts for it .*src\/pages\/pricing\.vue/);
  });
  it("another changed page's capture does not pass it either; the builder's own screenshots do", async () => {
    const { rows } = await judge([N, VUE]);
    assert.deepEqual(rows.map((r) => r.detail.includes("pricing") && !r.detail.startsWith(N)), [true, true]);
    assert.deepEqual((await judge([VUE], { shots: ["https://x/pricing-390.png", "https://x/pricing-1440.png"] })).rows, []);
  });
  it("a gated component counts through a captured page that renders it, not through another page", async () => {
    assert.deepEqual((await judge([`${C}hero.tsx`, `${C}card.tsx`])).rows, []);
    assert.match((await judge([`${C}hero.tsx`, `${C}card.tsx`], { drop: ["/dashboard"] })).rows.map((r) => r.detail).join(), /which does not show web\/src\/components\/card\.tsx/);
  });
  it("the cap never cuts the only page that shows a gated component; data and style files take any capture", async () => {
    const files = [`${C}hero.tsx`, `${C}card.tsx`, `${C}chart.tsx`], { scope, rows } = await judge(files, { max: 1 });
    assert.deepEqual([routes(scope).sort(), rows], [["/", "/dashboard", "/dashboard/jobs/[id]"], []]);
    assert.deepEqual((await judge([`${C}copy.json`, `${C}x.css`], { tracked: [...Object.keys(REPO), `${C}copy.json`, `${C}x.css`] })).rows, []);
  });
  it("a component only an excluded page uses is captured there; a README or font beside a page change is not refused", async () => {
    const T = `${C}table.tsx`, repo = { ...REPO, [T]: "", [`${A}admin/page.tsx`]: 'import "@/components/table";' };
    const { scope, rows } = await judge([T], { repo, tracked: Object.keys(repo) });
    assert.deepEqual([routes(scope), rows], [["/admin"], []]);
    const extra = [`${C}README.md`, `${C}font.ttf`];
    assert.deepEqual((await judge([N, ...extra], { tracked: [...Object.keys(REPO), ...extra] })).rows, []);
  });
  it("the park note does not blame a capture that worked", async () => {
    const note = visualParkNote({ failures: (await judge([VUE])).rows, capture: "x", branch: "b" });
    assert.match(note, /cannot work out the route of a changed page/);
    assert.doesNotMatch(note, /Fix `pages\.capture`/);
  });
  it("a changed Next page and layout pass on their own captures; a deleted page needs none and the note says so", async () => {
    assert.deepEqual((await judge([N, `${A}dashboard/layout.tsx`])).rows, []);
    for (const gone of [`${A}gone/page.tsx`, "src/pages/gone.vue"]) {
      const { scope, rows } = await judge([gone]);
      assert.deepEqual(rows, []);
      assert.match(captureRoutesNote(scope, 6), /deleted: .*gone.* \(nothing left to render, so no screenshot applies\)/);
    }
  });
});
