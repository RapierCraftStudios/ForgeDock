// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parsePagesConfig, pageChange, specOnlyFailures, pageFiles, designOnlyFiles, contractBriefProblems, pageFailures, designSpecApproved, designHold, designLabelApproved, isShotRef, pageRouteOf } from "./pagegate.mjs";
import { pagePlanNote, domainChecksBlock } from "./prompts.mjs";
import { pathDomains } from "./review-trigger.mjs";
import { validateContract, precheck } from "./conformance.mjs";

const cfg = parsePagesConfig(undefined, { hasAppPages: true });
// The shape of the AlterLab Store PRs (#5428): listing pages with null samples, no structured data, no sitemap, no briefs.
const storeFiles = ["web/app/store/[slug]/page.tsx"];
const storeDiff = "+++ b/web/app/store/[slug]/page.tsx\n+<p>Sample output [[null]]</p>\n+<p>Success rate 0.0%</p>\n+<a href=\"/pricing\">x</a>\n";
const read = (p) => (p === storeFiles[0] ? "export default function P() { return null }" : "");

describe("page gate (#5428)", () => {
  it("is on by default only for app repos and off when disabled", () => {
    assert.equal(parsePagesConfig(undefined), null);
    assert.equal(parsePagesConfig({ enabled: false }, { hasAppPages: true }), null);
    assert.deepEqual(cfg.require, ["design", "seo_intent", "geo"]);
    assert.equal(parsePagesConfig({ routes: ["site/**/*.html"] }).routes.length, 1);
    assert.deepEqual(pageFiles(["web/app/a/page.tsx", "web/app/a/page.test.tsx", "web/app/api/x/route.ts"], cfg), ["web/app/a/page.tsx"]);
    assert.equal(pagePlanNote(null), "");
    assert.match(pagePlanNote(cfg), /page_gate/);
    assert.match(pagePlanNote({ ...cfg, capture: "pw" }), /app\/\*\*\/page[^]*page_gate\.screenshots/);
    assert.doesNotMatch(pagePlanNote(cfg), /engine captures/);
  });
  it("replay at contract time: a page deliverable with no design spec, ICP or GEO brief fails validateContract", () => {
    const c = { deliverables: [{ id: "D1", path: storeFiles[0], change: "x", requirements: ["R1"] }] };
    assert.equal(contractBriefProblems(c, cfg).length, 1);
    const partial = { ...c, page_gate: { design_spec: "", seo: { intent: "buy tools" }, geo: {} } };
    const p = contractBriefProblems(partial, cfg).join("\n");
    assert.match(p, /design_spec/); assert.match(p, /seo is missing .*icp/); assert.match(p, /geo is missing/);
    const issue = "Add the store page";
    const v = validateContract({ requirements: [{ id: "R1", quote: "Add the store page", disposition: "deliver" }], deliverables: c.deliverables, validate: [{ id: "V1", command: "true" }] }, issue, { pages: cfg });
    assert.ok(v.problems.some((x) => /page_gate/.test(x)));
    const ok = { ...c, page_gate: { design_spec: "#1 FORGE:DESIGN_SPEC", seo: { intent: "a", icp: "b", title: "c", h1: "d", meta: "e", structured_data: "Product", links_in: ["/"], links_out: ["/x"], gsc_baseline: "none", measure_by: "2027-01-01" }, geo: { surfaces: ["llms.txt"], agent_question: "q?" } } };
    assert.deepEqual(contractBriefProblems(ok, cfg), []);
    assert.deepEqual(contractBriefProblems(c, null), []);
  });
  it("replay at CI: null samples, missing structured data, sitemap, canonical, design and screenshots all fail precheck", async () => {
    const f = await pageFailures({ cfg, files: storeFiles, diff: storeDiff, readFile: read, tracked: storeFiles, designApproved: false });
    assert.deepEqual([...new Set(f.map((x) => x.kind))].sort(), ["page_canonical_missing", "page_design_missing", "page_forbidden_pattern", "page_link_broken", "page_metadata_missing", "page_sitemap_missing", "page_structured_data_missing", "page_visual_missing"]);
    const pc = precheck({ contract: { requirements: [], deliverables: [], validate: [] }, result: {}, changedFiles: storeFiles, pageFailures: f });
    assert.ok(pc.failures.some((x) => x.kind === "page_sitemap_missing"));
  });
  it("passes a complete page, ignores repos without pages, and runs pages.lint", async () => {
    const good = (p) => (p === storeFiles[0] ? "export const metadata = {alternates:{canonical:'/s'}}; <script type=\"application/ld+json\"/>" : "");
    const files = [...storeFiles, "web/app/sitemap.ts"];
    const diff = "+++ b/web/app/store/[slug]/page.tsx\n+<a href=\"/store\">all</a>\n";
    const tracked = [...files, "web/app/store/page.tsx"];
    const shots = { page_gate: { screenshots: ["home-390.png", "home-1440.png"] } };
    assert.deepEqual(await pageFailures({ cfg, files, diff, readFile: good, tracked, designApproved: true, result: shots }), []);
    assert.deepEqual(await pageFailures({ cfg, files: ["src/cli.ts"], diff: "", tracked: [] }), []);
    assert.deepEqual(await pageFailures({ cfg: null, files: storeFiles }), []);
    const lint = { ...cfg, lint: "bash lint.sh" };
    const bad = await pageFailures({ cfg: lint, files, diff, readFile: good, tracked, designApproved: true, result: shots, run: async () => ({ rc: 1, output: "nope" }) });
    assert.deepEqual(bad.map((x) => x.kind), ["page_lint_failed"]);
  });
  it("reads design spec approval and adds design + seo-geo review domains", () => {
    assert.equal(designSpecApproved([{ body: "<!-- FORGE:DESIGN_SPEC -->\n{}" }]), true);
    assert.equal(designSpecApproved([{ body: "FORGE:DESIGN_SPEC status: draft" }]), false);
    assert.equal(designSpecApproved([]), false);
    const d = pathDomains(storeFiles, { pages: cfg });
    assert.ok(d.includes("design") && d.includes("seo-geo"));
    assert.ok(!pathDomains(storeFiles).includes("design"));
    assert.match(domainChecksBlock(["seo-geo"]), /canonical/);
  });
});

describe("design hold (#5442)", () => {
  it("holds design:* before approval and lifts on design:approved", () => {
    assert.equal(designHold([{ name: "design:needed" }]), "design:needed");
    assert.equal(designHold(["design:needed", "design:approved"]), null);
    assert.equal(designHold([{ name: "bug" }]), null);
    assert.equal(designLabelApproved([{ name: "design:approved" }]), true);
    assert.equal(designLabelApproved([]), false);
  });
});

describe("page gate exclusions (#5585)", () => {
  const admin = "web/src/app/(site)/admin/page.tsx", pub = storeFiles[0];
  const ex = parsePagesConfig({ exclude: ["web/src/app/**/admin/**"], design_only: ["web/src/app/**/dash/**"] }, { hasAppPages: true });
  const dash = "web/src/app/dash/page.tsx";
  it("parses exclude and design_only, default empty", () => {
    assert.deepEqual([cfg.exclude, cfg.design_only], [[], []]);
    assert.deepEqual(ex.exclude, ["web/src/app/**/admin/**"]);
  });
  it("an excluded route is not a public page at contract time or in precheck", async () => {
    assert.deepEqual(pageFiles([admin, pub], ex), [pub]);
    assert.deepEqual(pageFiles([admin], cfg), [admin]);
    const c = { deliverables: [{ id: "D1", path: admin, change: "x", requirements: ["R1"] }] };
    assert.deepEqual(contractBriefProblems(c, ex), []);
    assert.equal(contractBriefProblems(c, cfg).length, 1);
    assert.deepEqual(await pageFailures({ cfg: ex, files: [admin], diff: `+++ b/${admin}\n+[[null]]\n`, tracked: [admin], designApproved: false }), []);
  });
  it("auto-excludes a noindex page or layout when the file can be read", async () => {
    const rd = (p) => (p === admin ? "export const metadata = { robots: { index: false } }" : p === "web/app/x/layout.tsx" ? "<meta name=robots content=noindex>" : "");
    assert.deepEqual(pageFiles([admin], cfg, { readFile: rd }), []);
    assert.deepEqual(pageFiles(["web/app/x/page.tsx"], cfg, { readFile: rd }), []);
    assert.deepEqual(pageFiles([admin], cfg), [admin]);
    assert.deepEqual(pageFiles([pub], cfg, { readFile: rd }), [pub]);
    const c = { deliverables: [{ id: "D1", path: admin, change: "x", requirements: ["R1"] }] };
    assert.deepEqual(contractBriefProblems(c, cfg, { readFile: rd }), []);
    assert.deepEqual(await pageFailures({ cfg, files: [admin], diff: "", readFile: rd, tracked: [admin], designApproved: false }), []);
  });
  it("design_only keeps the design requirement but not SEO/GEO", async () => {
    assert.deepEqual(designOnlyFiles([dash, pub], ex), [dash]);
    assert.deepEqual(pageFiles([dash], ex), []);
    const c = { deliverables: [{ id: "D1", path: dash, change: "x", requirements: ["R1"] }] };
    const p = contractBriefProblems(c, ex);
    assert.equal(p.length, 1); assert.match(p[0], /design_spec/);
    assert.deepEqual(contractBriefProblems({ ...c, page_gate: { design_spec: "#1 FORGE:DESIGN_SPEC" } }, ex), []);
    const f = await pageFailures({ cfg: ex, files: [dash], diff: "", tracked: [dash], designApproved: false });
    assert.deepEqual(f.map((x) => x.kind).sort(), ["page_design_missing", "page_visual_missing"]);
  });
});

describe("copy-only edits to existing pages (#5648)", () => {
  const docs = "web/src/app/(site)/docs/api/search/page.tsx", mig = "docs/migrations/search-to-serp/page.tsx", gen = "docs/api/generated/search/page.tsx";
  const copyDiff = (f) => `+++ b/${f}\n-    Searches Google and Bing.\n+    Searches the web.\n`;
  const body = (f) => (f === docs || f === mig ? Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n") : "");
  const files = [docs, mig, gen], diff = files.map(copyDiff).join("");
  const kinds = (f) => f.map((x) => x.kind).sort();
  it("pageChange: new, copy, rewrite, generated; unknown fails closed", () => {
    const o = { added: [], diff, readFile: body };
    assert.equal(pageChange(docs, o), "copy");
    assert.equal(pageChange(gen, o), "generated");
    assert.equal(pageChange(docs, { ...o, added: [docs] }), "new");
    assert.equal(pageChange(docs, { ...o, added: null }), "new");
    assert.equal(pageChange(docs, { ...o, diff: "" }), "new");
    assert.equal(pageChange(docs, { ...o, diff: `+++ b/${docs}\n+<div className="x">hi</div>\n` }), "rewrite");
    assert.equal(pageChange(docs, { ...o, threshold: 0.01 }), "rewrite");
  });
  it("copy-only modified pages need a visual check, not a design spec; generated pages need nothing", async () => {
    const f = await pageFailures({ cfg, files, diff, readFile: body, tracked: files, added: [], designApproved: false });
    assert.deepEqual(kinds(f), ["page_visual_missing"]);
    assert.ok(!f.some((x) => x.detail.includes("generated")));
    const shots = { page_gate: { screenshots: ["a-390.png", "a-1440.png"] } };
    assert.deepEqual(await pageFailures({ cfg, files, diff, readFile: body, tracked: files, added: [], designApproved: false, result: shots }), []);
  });
  it("a new page, a markup rewrite, or unknown change info still needs the design spec", async () => {
    assert.ok(kinds(await pageFailures({ cfg, files: [docs], diff, readFile: body, tracked: [docs], added: [docs], designApproved: false })).includes("page_design_missing"));
    assert.ok(kinds(await pageFailures({ cfg, files: [docs], diff, readFile: body, tracked: [docs], designApproved: false })).includes("page_design_missing"));
    const md = `+++ b/${docs}\n+<section className="grid">x</section>\n`;
    assert.ok(kinds(await pageFailures({ cfg, files: [docs], diff: md, readFile: body, tracked: [docs], added: [], designApproved: false })).includes("page_design_missing"));
  });
  it("contract: on-base page deliverables skip the new-page briefs, generated ones too", () => {
    const c = { deliverables: files.map((path) => ({ path })) };
    assert.equal(contractBriefProblems(c, cfg).length, 1);
    assert.deepEqual(contractBriefProblems(c, cfg, { baseFiles: [docs, mig, gen] }), []);
    assert.deepEqual(contractBriefProblems({ deliverables: [{ path: gen }] }, cfg), []);
  });
  it("#5770: free text is not a screenshot; engine-captured links pass with no builder screenshots; a failed capture is page_visual_failed", async () => {
    const o = { cfg, files, diff, readFile: body, tracked: files, added: [], designApproved: true };
    assert.deepEqual(kinds(await pageFailures({ ...o, result: { page_gate: { screenshots: ["390/1440 per spec"] } } })), ["page_visual_missing"]);
    assert.deepEqual(kinds(await pageFailures({ ...o, result: { page_gate: { screenshots: ["a-390.png", "a-1440.png"] } }, exists: () => false })), ["page_visual_missing"]);
    const urls = { 390: "https://raw.githubusercontent.com/o/r/abc/1/a-390.png", 1440: "https://raw.githubusercontent.com/o/r/abc/1/a-1440.png" };
    const captures = { screenshots: Object.values(urls), errors: [], rows: o.files.map((f) => ({ route: pageRouteOf(f), urls })) };
    assert.deepEqual(await pageFailures({ ...o, result: {}, captures }), []);
    const f = await pageFailures({ ...o, result: {}, captures: { screenshots: [], errors: [{ route: "/a", viewport: 390, error: "blank page" }] } });
    assert.deepEqual(kinds(f), ["page_visual_failed"]);
    assert.match(f[0].detail, /blank page/);
    assert.equal(isShotRef("see PR"), false);
  });
});

describe("attribute-only page edits and spec-only failures (#5729)", () => {
  const page = "web/src/app/(site)/contact/page.tsx";
  const body = () => Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n");
  const d = (del, add) => `+++ b/${page}\n${del.flatMap((l) => l.split("\n")).map((l) => `-${l}`).join("\n")}\n${add.flatMap((l) => l.split("\n")).map((l) => `+${l}`).join("\n")}\n`;
  const o = (diff) => ({ added: [], diff, readFile: body });
  const link = (href, extra = "") => `      <Link href="${href}"${extra} className="btn">Book a demo</Link>`;
  it("href-only edit on a JSX line classifies copy for 5729", () => {
    assert.equal(pageChange(page, o(d([link("https://calendly.com/x")], [link("/contact")]))), "copy");
    assert.equal(pageChange(page, o(d([link("/a", ' target="_self"')], [link("/b", ' target="_blank"')]))), "copy");
  });
  it("a tag, className, attribute or import change stays rewrite", () => {
    assert.equal(pageChange(page, o(d([link("/a")], [`${link("/a")}\n      <Badge />`]))), "rewrite");
    assert.equal(pageChange(page, o(d([link("/a")], [link("/a").replace("btn", "btn-lg")]))), "rewrite");
    assert.equal(pageChange(page, o(d([link("/a")], [link("/a", " download")]))), "rewrite");
    assert.equal(pageChange(page, o(d(['import a from "a"'], ['import a from "b"']))), "rewrite");
  });
  it("href-only edit needs no spec", async () => {
    const diff = d([link("/a")], [link("/b")]);
    const f = await pageFailures({ cfg, files: [page], diff, readFile: body, tracked: [page], added: [], designApproved: false });
    assert.ok(!f.some((x) => x.kind === "page_design_missing"));
  });
  it("rewrite with no spec yields one spec failure for 5729", async () => {
    const diff = d([link("/a")], [`${link("/a")}\n      <Badge />`]);
    const pf = await pageFailures({ cfg, files: [page], diff, readFile: body, tracked: [page], added: [], designApproved: false });
    const { designFailures } = await import("./design-gate.mjs");
    const dcfg = { system: [], routes: ["web/src/app/**/page.tsx"], exclude: [], gate: "blocking", specLabel: "design:approved", neededLabel: "design:needed", viewports: [390, 1440], requireVisual: true };
    const df = designFailures({ cfg: dcfg, files: [page], added: [], diff, readFile: body, covered: [page] });
    const all = [...pf, ...df];
    assert.equal(all.filter((x) => x.kind === "page_design_missing" || x.kind === "design_spec_missing").length, 1);
  });
  it("spec-only failure rows include page_visual_missing without capture for 5729", async () => {
    const diff = d([link("/a")], [`${link("/a")}\n      <Badge />`]);
    const pf = await pageFailures({ cfg, files: [page], diff, readFile: body, tracked: [page], added: [], designApproved: false });
    assert.ok(pf.some((x) => x.kind === "page_visual_missing"));
    assert.equal(specOnlyFailures(pf.filter((x) => ["page_design_missing", "page_visual_missing"].includes(x.kind))), true);
    assert.equal(specOnlyFailures([{ kind: "page_design_missing" }, { kind: "page_metadata_missing" }]), false);
    assert.equal(specOnlyFailures([]), false);
  });
  it("a bug-labelled issue treats a className edit as copy, but never an added tag", () => {
    const cls = d([link("/a")], [link("/a").replace("btn", "btn-lg")]);
    assert.equal(pageChange(page, o(cls)), "rewrite");
    assert.equal(pageChange(page, { ...o(cls), bugFix: true }), "copy");
    assert.equal(pageChange(page, { ...o(d([link("/a")], [`${link("/a")}\n      <Badge />`])), bugFix: true }), "rewrite");
  });
  it("a remote sandbox with no engine capture does not demand a builder screenshot claim; a failed capture still fails", async () => {
    const diff = d([link("/a")], [link("/b")]), a = { cfg, files: [page], diff, readFile: body, tracked: [page], added: [], designApproved: true };
    assert.ok((await pageFailures(a)).some((x) => x.kind === "page_visual_missing"));
    assert.ok(!(await pageFailures({ ...a, remoteNoCapture: true })).some((x) => x.kind === "page_visual_missing"));
    assert.ok((await pageFailures({ ...a, remoteNoCapture: true, captures: { screenshots: [], errors: [{ route: "/contact", error: "blank" }] } })).some((x) => x.kind === "page_visual_failed"));
  });
});

describe("capture routes config and sampled captures (#7055)", () => {
  it("reads capture_routes and capture_max; junk keeps the defaults", () => {
    const p = (o) => { const c = parsePagesConfig(o, { hasAppPages: true }); return [c.capture_routes, c.capture_max]; };
    assert.deepEqual(p({}), [[], 6]);
    assert.deepEqual(p({ capture_routes: ["/", "/dashboard", "no-slash", "/a b", "/"], capture_max: "3" }), [["/", "/dashboard"], 3]);
    assert.deepEqual(p({ capture_max: 0 })[1], 6);
  });
  it("a failed sample does not override screenshots the builder supplied; a failed changed page does", async () => {
    const c = parsePagesConfig({ routes: ["src/routes/**"], require: ["design"] }), files = ["src/routes/a.svelte"];
    const kinds = async (sampled, screenshots) => (await pageFailures({ cfg: c, files, added: [], designApproved: true, result: { page_gate: { screenshots } }, captures: { sampled, errors: [{ route: "/", error: "x" }], screenshots: [] } })).map((r) => r.kind);
    const shots = ["https://x/a-390.png", "https://x/a-1440.png"];
    assert.deepEqual(await kinds(true, shots), []);
    assert.deepEqual(await kinds(false, shots), ["page_visual_failed"]);
    assert.deepEqual(await kinds(true, []), ["page_visual_failed"]);
  });
});
