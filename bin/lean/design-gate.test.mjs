// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseDesignConfig, designOn, designFiles, designPages, routeOf, specApproved, parentRefOf, inheritedApproval, designGate, designGateNote, critiqueMarkup, visualGate, designFailures, visualParkNote, visualGateComment, bindingNote, specRoutes, specRouteRows } from "./design-gate.mjs";
import { precheck } from "./conformance.mjs";
import { parseForgeYaml } from "../forge-utils.mjs";

// The AlterLab block as filed on #5330 (2026-11-10): these exact keys are consumed.
const YAML = `design:
  gate: blocking
  routes: ["web/src/app/(site)/**/page.tsx", "web/src/app/(site)/**/layout.tsx"]
  exclude: ["web/src/app/(site)/api/**"]
  system: [web/src/components/marketing/home, web/src/components/dashboard, web/src/components/ui]
  spec_label: design:approved
  needed_label: design:needed
  directions_param: dir
  viewports: [390, 1440]
  require_visual_check: true
`;
const cfg = parseDesignConfig(parseForgeYaml(YAML).design);

/** The regression fixture: Hands 2026-11-09, a plain-text hero, empty Needs/Evidence/Action boxes, a bare "Get access" link. */
const HANDS_BAD = `export default function Page() {
  return (
    <main>
      <h1>AlterLab Hands</h1>
      <p>Delegate any task to a person.</p>
      <div className="rounded border p-4"><h3>Needs</h3></div>
      <div className="rounded border p-4"></div>
      <div className="rounded border p-4" />
      <a href="/signup">Get access</a>
    </main>
  );
}`;
const HANDS_GOOD = `import { Hero } from "@/components/marketing/home/Hero";
import { NeedCard } from "@/components/marketing/home/NeedCard";
export default function Page() {
  return (
    <main>
      <Hero title="AlterLab Hands" />
      <section className="grid">
        <NeedCard title="Needs" body="A named task with an owner." />
        <div className="rounded border p-4"><h3>Evidence</h3><p>Receipts and photos.</p></div>
      </section>
      <Button asChild><a href="/signup">Get access</a></Button>
    </main>
  );
}`;

describe("design config (#5330 R15)", () => {
  it("parses the AlterLab keys exactly", () => {
    assert.equal(cfg.gate, "blocking");
    assert.deepEqual(cfg.routes, ["web/src/app/(site)/**/page.tsx", "web/src/app/(site)/**/layout.tsx"]);
    assert.deepEqual(cfg.exclude, ["web/src/app/(site)/api/**"]);
    assert.equal(cfg.system.length, 3);
    assert.equal(cfg.specLabel, "design:approved"); assert.equal(cfg.neededLabel, "design:needed"); assert.equal(cfg.directionsParam, "dir");
    assert.deepEqual(cfg.viewports, [390, 1440]); assert.equal(cfg.requireVisual, true);
    assert.ok(designOn(cfg));
  });
  it("defaults: advisory, 390/1440, label design:approved, rendered check required", () => {
    const c = parseDesignConfig({ routes: ["web/app/**"], gate: "bogus" });
    assert.deepEqual([c.gate, c.viewports, c.specLabel, c.requireVisual], ["advisory", [390, 1440], "design:approved", true]);
    assert.equal(parseDesignConfig({ routes: "web/app/**, other/**", require_visual_check: "false" }).requireVisual, false);
  });
  it("opt-in: no design block or no design.routes means the gate is off and nothing is routed", () => {
    for (const c of [null, undefined, parseDesignConfig(undefined), parseDesignConfig({ system: ["docs/ds.md"] }), parseDesignConfig({ gate: "blocking" })]) {
      assert.equal(designOn(c), false);
      assert.deepEqual(designGate({ files: ["web/app/x/page.tsx"], cfg: c }), { route: false, blocked: false, pages: [], reason: "" });
      assert.equal(designGateNote(designGate({ files: ["web/app/x/page.tsx"], cfg: c })), "");
      assert.deepEqual(designFailures({ cfg: c, files: ["web/app/x/page.tsx"], readFile: () => HANDS_BAD }), []);
      assert.equal(visualGate({ cfg: c, files: ["web/app/x/page.tsx"] }).verdict, "SKIP");
    }
    assert.deepEqual(parseDesignConfig({ system: ["docs/ds.md"] }).system, ["docs/ds.md"]); // system is still read for UI lanes
  });
});

describe("design routing (#5330 R11)", () => {
  const P = "web/src/app/(site)/hands/page.tsx";
  it("selects user-visible route files, minus exclude and tests", () => {
    const files = [P, "web/src/app/(site)/layout.tsx", "web/src/app/(site)/api/x/page.tsx", "web/src/app/(site)/hands/page.test.tsx", "web/src/app/dashboard/page.tsx", "services/api/x.py"];
    assert.deepEqual(designFiles(files, cfg), [P, "web/src/app/(site)/layout.tsx"]);
    assert.deepEqual(designPages(files, cfg), [P]);
    assert.equal(routeOf(P), "/hands"); assert.equal(routeOf("web/src/app/(site)/layout.tsx"), "/");
  });
  it("a predicted new page.tsx under design.routes with no spec is routed to /design and blocked with gate: blocking", () => {
    const g = designGate({ files: [P, "src/a.mjs"], cfg });
    assert.deepEqual([g.route, g.blocked, g.pages], [true, true, [P]]);
    assert.match(g.reason, /\/design/); assert.match(designGateNote(g), /stop with a block asking for \/design/);
  });
  it("advisory routes without blocking", () => {
    const g = designGate({ files: [P], cfg: { ...cfg, gate: "advisory" } });
    assert.deepEqual([g.route, g.blocked], [true, false]); assert.match(designGateNote(g), /reference a \/design spec/);
  });
  it("a FORGE:DESIGN_SPEC comment or the spec label clears it; a draft spec does not", () => {
    assert.equal(designGate({ files: [P], cfg, comments: [{ body: "<!-- FORGE:DESIGN_SPEC -->\nok" }] }).route, false);
    assert.equal(designGate({ files: [P], cfg, labels: [{ name: "design:approved" }] }).route, false);
    assert.equal(designGate({ files: [P], cfg, comments: [{ body: '<!-- FORGE:DESIGN_SPEC {"status":"draft"} -->' }] }).route, true);
    assert.equal(specApproved({ labels: ["design:approved"], cfg }), true);
  });
  it("a change that adds no page entry (a component, an excluded api route) is not routed", () => {
    assert.equal(designGate({ files: ["web/src/components/ui/button.tsx", "web/src/app/(site)/api/x/page.tsx"], cfg }).route, false);
  });
});

describe("deterministic render critique floor (#5330 R14)", () => {
  const ids = (src) => critiqueMarkup(src).map((f) => f.id);
  it("flags the plain-text hero page with empty boxes", () => {
    const f = ids(HANDS_BAD);
    assert.ok(f.includes("empty_box")); assert.ok(f.includes("plain_text_hero")); assert.ok(f.includes("bare_cta"));
  });
  it("passes a page with components, filled cards and a real button", () => assert.deepEqual(critiqueMarkup(HANDS_GOOD), []));
  it("placeholder copy and null samples block", () => {
    assert.ok(ids("<main><Hero/><p>Lorem ipsum dolor</p></main>").includes("placeholder_text"));
    assert.ok(ids("<main><Hero/><p>[[null]]</p></main>").includes("placeholder_text"));
  });
  it("decorative dividers, skeletons and commented-out boxes are not empty boxes", () => {
    assert.deepEqual(ids('<main><Hero/><div className="border-t" /><div className="rounded animate-pulse" /><div aria-hidden className="rounded border" />{/* <div className="rounded border"></div> */}</main>'), []);
  });
});

describe("visual gate (#5330 R12, R14; shared with #5369)", () => {
  const P = "web/src/app/(site)/hands/page.tsx";
  const shots = { "/hands": { screenshots: ["shots/hands-390.png", "shots/hands-1440.png"], verdict: "PASS" } };
  it("regression fixture: a bundle adding the plain-text hero page with empty boxes fails the gate", () => {
    const g = visualGate({ cfg, files: [P], specs: true, sources: { [P]: HANDS_BAD } });
    assert.equal(g.verdict, "FAIL");
    assert.ok(g.rows.some((r) => r.kind === "visual_critique_failed" && /empty_box/.test(r.detail)));
    assert.ok(g.rows.some((r) => /plain_text_hero/.test(r.detail)));
  });
  it("the same bundle through the lane precheck is a conformance.unimplemented failure", () => {
    const rows = designFailures({ cfg, files: [P], specs: true, readFile: () => HANDS_BAD });
    assert.ok(rows.length >= 2); assert.ok(rows.every((r) => r.code === "conformance.unimplemented"));
    const p = precheck({ contract: { requirements: [], deliverables: [{ id: "D1", path: P }] }, result: { status: "fixed" }, changedFiles: [P], pageFailures: rows });
    assert.ok(JSON.stringify(p).includes("visual_critique_failed"));
  });
  it("blocking: a missing spec yields a failure; a good page with a spec, screenshots at both viewports and a PASS verdict passes", () => {
    assert.equal(visualGate({ cfg, files: [P], specs: false, sources: { [P]: HANDS_GOOD } }).rows[0].kind, "design_spec_missing");
    const g = visualGate({ cfg, files: [P], specs: true, sources: { [P]: HANDS_GOOD }, evidence: shots, rendered: true });
    assert.deepEqual([g.verdict, g.rows], ["PASS", []]);
  });
  it("rendered evidence is required: a missing viewport, a missing verdict or a non-PASS verdict fails", () => {
    const run = (evidence) => visualGate({ cfg, files: [P], specs: true, sources: { [P]: HANDS_GOOD }, evidence, rendered: true });
    assert.match(run({ "/hands": { screenshots: ["a-1440.png"], verdict: "PASS" } }).rows[0].detail, /390px/);
    assert.equal(run({}).rows.map((r) => r.kind).join(), "visual_screenshots_missing,visual_critique_missing");
    assert.match(run({ "/hands": { ...shots["/hands"], verdict: "BUDGET-EXHAUSTED" } }).rows[0].detail, /BUDGET-EXHAUSTED/);
    assert.equal(visualGate({ cfg: { ...cfg, requireVisual: false }, files: [P], specs: true, rendered: true }).verdict, "PASS");
  });
  it("advisory reports the same rows but never fails; lane precheck returns no rows", () => {
    const a = { ...cfg, gate: "advisory" };
    const g = visualGate({ cfg: a, files: [P], specs: false, sources: { [P]: HANDS_BAD } });
    assert.equal(g.verdict, "ADVISORY"); assert.ok(g.rows.length >= 2);
    assert.deepEqual(designFailures({ cfg: a, files: [P], readFile: () => HANDS_BAD }), []);
    assert.deepEqual(designFailures({ cfg: a, files: [P], readFile: () => HANDS_BAD, shots: ["a-390.png", "a-1440.png"], exists: () => true }), []);
  });
  it("per-route specs: only the route without a spec is flagged", () => {
    const Q = "web/src/app/(site)/pricing/page.tsx";
    const g = visualGate({ cfg, files: [P, Q], specs: { "/hands": true } });
    assert.deepEqual(g.rows.map((r) => r.route), ["/pricing"]);
  });
  it("nothing user-visible in the bundle: PASS with no routes", () => {
    const g = visualGate({ cfg, files: ["services/api/x.py"] });
    assert.deepEqual([g.verdict, g.routes.length], ["PASS", 0]);
  });
  it("the comment lists each route with its screenshots and the verdict", () => {
    const g = visualGate({ cfg, files: [P], specs: true, sources: { [P]: HANDS_GOOD }, evidence: shots, rendered: true });
    const c = visualGateComment(g, shots);
    assert.match(c, /FORGE:VISUAL_GATE/); assert.match(c, /Visual gate: PASS/); assert.match(c, /hands-390\.png/);
  });
});

describe("lane precheck screenshot evidence (#6952)", () => {
  const P = "web/src/app/(site)/dashboard/track/page.tsx", run = (o) => designFailures({ cfg, files: [P], specs: true, added: [], diff: "", readFile: () => HANDS_GOOD, ...o });
  it("lane precheck refuses text-only visual check (#6952)", () => {
    const rows = run({ shots: ["not rendered: no Chromium on this host. Screenshots at 1440/390 are owed"] });
    assert.deepEqual(rows.map((r) => [r.code, r.kind]), [["conformance.unimplemented", "visual_screenshots_missing"]]);
    assert.match(rows[0].detail, /390, 1440px/);
    assert.equal(run({ shots: [] }).length, 1);
  });
  it("image links or existing paths at every viewport pass; one viewport missing is refused", () => {
    assert.deepEqual(run({ shots: ["https://x/track-390.png", "https://x/track-1440.png"] }), []);
    assert.match(run({ shots: ["https://x/track-1440.png"] })[0].detail, /390px/);
    assert.equal(run({ shots: ["a-390.png", "a-1440.png"], exists: () => false }).length, 1);
  });
  it("advisory gate still refuses; require_visual_check false, generated routes and a caller without evidence do not", () => {
    assert.equal(designFailures({ cfg: { ...cfg, gate: "advisory" }, files: [P], shots: [] }).length, 1);
    assert.deepEqual(run({ cfg: { ...cfg, requireVisual: false }, shots: [] }), []);
    assert.deepEqual(designFailures({ cfg, files: [P], specs: true, readFile: () => HANDS_GOOD }), []);
    assert.deepEqual(designFailures({ cfg, files: ["services/api/x.py"], shots: [] }), []);
    assert.deepEqual(designFailures({ cfg: { ...cfg, routes: [] }, files: [P], shots: [] }), []);
  });
});

describe("park note for missing screenshots (#6995)", () => {
  const P = "web/src/app/(site)/dashboard/billing/page.tsx", failures = designFailures({ cfg, files: [P], specs: true, added: [], diff: "", readFile: () => HANDS_GOOD, shots: [] });
  const note = (o = {}) => visualParkNote({ failures, remote: true, branch: "feat/issue-7-lean", viewports: [390, 1440], ...o });
  it("no capture configured: names the route, widths, cause, branch and both ways out", () => {
    const n = note();
    for (const re of [/Blocked only on screenshots\*\* of \/dashboard\/billing at 390px and 1440px/, /no `pages\.capture` command/, /remote sandbox/, /`feat\/issue-7-lean`/, /Set `pages\.capture` in forge\.yaml/, /merge it by hand/]) assert.match(n, re);
    assert.doesNotMatch(note({ remote: false }), /remote sandbox/);
  });
  it("a capture that failed names its error; other failures say the screenshots are not the only blocker; no screenshot failure adds nothing", () => {
    assert.match(note({ capture: "bash cap.sh", captureErrors: [{ error: "capture command exited 127" }] }), /ran but failed: capture command exited 127/);
    assert.match(note({ capture: "bash cap.sh", captureScope: "Visual check: no route captured. no changed file renders a page" }), /produced no screenshot for these routes\. Visual check: no route captured\. no changed file renders a page\./); // #7055
    assert.match(note({ failures: [...failures, { code: "x", kind: "validate_failed", detail: "y" }] }), /Also blocked on screenshots/);
    assert.equal(visualParkNote({ failures: [{ kind: "validate_failed", detail: "y" }] }), "");
  });
});

describe("copy-only edits to existing pages (#5648)", () => {
  const P = "web/src/app/(site)/docs/api/search/page.tsx", G = "web/src/app/(site)/docs/api/generated/search/page.tsx";
  const diff = `+++ b/${P}\n-Google\n+the web\n+++ b/${G}\n-Google\n+the web\n`;
  it("visualGate: a copy change needs no spec, generated is exempt, unknown still needs a spec", () => {
    assert.deepEqual(visualGate({ cfg, files: [P, G], specs: false, changes: { [P]: "copy", [G]: "generated" } }).rows, []);
    assert.ok(visualGate({ cfg, files: [P], specs: false, changes: { [P]: "rewrite" } }).rows.some((r) => r.kind === "design_spec_missing"));
    assert.ok(visualGate({ cfg, files: [P], specs: false }).rows.some((r) => r.kind === "design_spec_missing"));
  });
  it("designFailures: modified copy passes without a spec; new or unknown fails closed", () => {
    const a = { ...cfg, gate: "blocking" }, rd = () => Array.from({ length: 30 }, (_, i) => `row ${i}`).join("\n");
    assert.deepEqual(designFailures({ cfg: a, files: [P, G], added: [], diff, readFile: rd }), []);
    assert.ok(designFailures({ cfg: a, files: [P], added: [P], diff, readFile: rd }).some((r) => r.kind === "design_spec_missing"));
    assert.ok(designFailures({ cfg: a, files: [P], readFile: rd }).some((r) => r.kind === "design_spec_missing"));
  });
  it("designGate: a page already on the base is not routed to /design; a generated page is exempt", () => {
    assert.equal(designGate({ files: [P], cfg, baseFiles: [P] }).route, false);
    assert.equal(designGate({ files: [G], cfg }).route, false);
    assert.equal(designGate({ files: [P], cfg }).route, true);
  });
});

describe("designFailures dedupe against the page gate (#5729)", () => {
  const page = "web/src/app/(site)/pricing/page.tsx";
  const diff = `+++ b/${page}\n-<a href="/x">x</a>\n+<a href="/y">x</a>\n`;
  const base = { cfg, files: [page], added: [], diff, readFile: () => "line\n".repeat(60) };
  it("href-only edit is exempt from design_spec_missing", () => {
    assert.ok(!designFailures(base).some((r) => r.kind === "design_spec_missing"));
  });
  it("a rewrite keeps one design_spec_missing unless the page gate covers the file", () => {
    const rw = { ...base, diff: `+++ b/${page}\n+<div className="x">hi</div>\n` };
    assert.equal(designFailures(rw).filter((r) => r.kind === "design_spec_missing").length, 1);
    assert.equal(designFailures({ ...rw, covered: [page] }).filter((r) => r.kind === "design_spec_missing").length, 0);
  });
});

describe("#6335 the approved FORGE:DESIGN_SPEC and later decisions bind the lane", () => {
  const spec = (t, head = "<!-- FORGE:DESIGN_SPEC -->") => ({ body: `${head}\n${t}` });
  const SPEC = spec("Add a `#raw-results` band on /search-api.\nDeferred: /serp-api is not built now.");
  const dec = (t) => ({ body: `<!-- FORGE:DECISION {"v":1} -->\n## Decision\n${t}` });
  const page = (r) => `web/src/app/(site)/${r}/page.tsx`;

  it("specRoutes reads the chosen and the deferred routes", () => {
    const r = specRoutes([SPEC]);
    assert.deepEqual([...r.routes], ["/search-api"]);
    assert.deepEqual([...r.deferred], ["/serp-api"]);
  });

  it("specRouteRows flags a page route the DESIGN_SPEC does not list", () => {
    const rows = specRouteRows({ files: [page("serp-api")], cfg, comments: [SPEC] });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].kind, "design_route_contradicts_spec");
    assert.match(rows[0].detail, /serp-api.*defers/);
    assert.equal(specRouteRows({ files: [page("pricing")], cfg, comments: [SPEC] })[0].kind, "design_route_contradicts_spec");
  });

  it("specRouteRows lets the chosen route through and ignores drafts, no spec, modified pages and gate-off repos", () => {
    assert.deepEqual(specRouteRows({ files: [page("search-api")], cfg, comments: [SPEC] }), []);
    assert.deepEqual(specRouteRows({ files: [page("serp-api")], cfg, comments: [spec("/search-api", '<!-- FORGE:DESIGN_SPEC {"status":"draft"} -->')] }), []);
    assert.deepEqual(specRouteRows({ files: [page("serp-api")], cfg, comments: [] }), []);
    assert.deepEqual(specRouteRows({ files: [page("serp-api")], cfg, comments: [SPEC], added: [] }), []);
    assert.deepEqual(specRouteRows({ files: [page("serp-api")], cfg: null, comments: [SPEC] }), []);
  });

  it("the newest approved spec wins", () => {
    const newer = spec("Build /serp-api instead.");
    assert.deepEqual(specRouteRows({ files: [page("serp-api")], cfg, comments: [SPEC, newer] }), []);
    assert.equal(specRouteRows({ files: [page("search-api")], cfg, comments: [SPEC, newer] }).length, 1);
  });

  it("bindingNote: a fresh plan takes the spec and decisions; afterContract drops those before the contract", () => {
    const CONTRACT = { body: "<!-- FORGE:CONTRACT {} -->\nfrozen" };
    const all = bindingNote([dec("old owner call"), SPEC, CONTRACT, dec("newer owner call")]);
    assert.match(all, /raw-results/);
    assert.match(all, /old owner call/);
    assert.match(all, /newer owner call/);
    const after = bindingNote([dec("old owner call"), SPEC, CONTRACT, dec("newer owner call")], { afterContract: true });
    assert.match(after, /newer owner call/);
    assert.doesNotMatch(after, /old owner call|raw-results/);
    assert.equal(bindingNote([{ body: "plain comment" }]), "");
  });
});

describe("#6596 a decomposed child inherits its parent's design approval", () => {
  const P = "web/src/app/(site)/feeds/page.tsx";
  const SPEC = { body: "<!-- FORGE:DESIGN_SPEC -->\nRoutes: /feeds", author: { login: "x" } };
  it("#6596 child inherits parent design approval", async () => {
    const child = { body: "Part of #43301\n\nbuild /feeds", comments: [], labels: [] };
    assert.equal(designGate({ files: [P], cfg, comments: child.comments, labels: child.labels }).route, true, "alone it is gated");
    const gh = async (a) => (a[2] === "43301" ? JSON.stringify({ labels: [{ name: "design:approved" }], comments: [SPEC] }) : "{}");
    const inh = await inheritedApproval({ iss: child, gh, repo: "o/r", cfg });
    assert.equal(inh.comments.length, 1);
    const g = designGate({ files: [P], cfg, comments: inh.comments, labels: inh.labels });
    assert.deepEqual([g.route, g.blocked], [false, false]);
  });
  it("#6596 parent refs: Parent line, Part of, FORGE:DECOMPOSED link; none otherwise", () => {
    assert.equal(parentRefOf({ body: "x\n**Parent**: #5" }), 5);
    assert.equal(parentRefOf({ body: "Part of #6" }), 6);
    assert.equal(parentRefOf({ body: "x", comments: [{ body: "<!-- FORGE:DECOMPOSED -->\nParent: #7" }] }), 7);
    assert.equal(parentRefOf({ body: "see #8 for context", comments: [] }), null);
  });
  it("#6596 an unapproved, unreadable or absent parent adds nothing", async () => {
    const child = { body: "**Parent**: #9" };
    assert.deepEqual(await inheritedApproval({ iss: child, gh: async () => JSON.stringify({ labels: [{ name: "bug" }], comments: [{ body: "hello" }] }), repo: "o/r", cfg }), { comments: [], labels: [] });
    assert.deepEqual(await inheritedApproval({ iss: child, gh: async () => { throw new Error("x"); }, repo: "o/r", cfg }), { comments: [], labels: [] });
    assert.deepEqual(await inheritedApproval({ iss: { body: "none" }, gh: async () => "{}", repo: "o/r", cfg }), { comments: [], labels: [] });
  });
});
