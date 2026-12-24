// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { captureRoutes, captureRoutesNote } from "./capture-routes.mjs";
import { parseDesignConfig } from "./design-gate.mjs";
import { parsePagesConfig } from "./pagegate.mjs";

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
