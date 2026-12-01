// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { inLargeAb, parseBuilderRouting, classifyPath, routeBuilder, shouldEscalate, provisionalRoute, floorRoute, ESCALATE_TRIGGERS, DEFAULT_MID_MODEL } from "./routing.mjs";

const contract = (...paths) => ({ deliverables: paths.map((path, i) => ({ id: `D${i + 1}`, path, change: "x", requirements: ["R1"] })) });

describe("parseBuilderRouting (#4394)", () => {
  it("defaults to on with the default mid model; unknown modes are on; invalid ids fall back", () => {
    assert.deepEqual(parseBuilderRouting(), { mode: "on", midModel: DEFAULT_MID_MODEL, tier: "auto", largeAb: 0 });
    assert.equal(DEFAULT_MID_MODEL, "claude-sonnet-5-5");
    assert.equal(parseBuilderRouting({ mode: "OFF" }).mode, "off");
    assert.equal(parseBuilderRouting({ mode: "shadow" }).mode, "on");
    assert.equal(parseBuilderRouting({ midModel: "claude-haiku-5-5" }).midModel, "claude-haiku-5-5");
    assert.equal(parseBuilderRouting({ midModel: "openai/gpt[1m]" }).midModel, DEFAULT_MID_MODEL);
    assert.equal(parseBuilderRouting({ midModel: "sonnet; rm -rf /" }).midModel, DEFAULT_MID_MODEL);
    assert.equal(parseBuilderRouting({ midModel: "opus[1m]" }).midModel, "opus[1m]");
  });
});

describe("classifyPath (#4394)", () => {
  it("classifies tests across ecosystems", () => {
    for (const p of ["src/a.test.ts", "web/b.spec.tsx", "pkg/c_test.go", "tests/test_d.py", "app/test_e.py", "crates/x/tests/it.rs", "src/__tests__/f.js", "spec/models/user_spec.rb", "src/test/java/FooTest.java"]) {
      assert.equal(classifyPath(p), "test", p);
    }
  });
  it("classifies docs, config and code; lockfiles are code", () => {
    for (const p of ["README.md", "docs/guide.mdx", "devdocs/modules/lean.md", "CHANGES.rst", "notes.txt", "docs/img/arch.svg"]) assert.equal(classifyPath(p), "docs", p);
    for (const p of ["forge.yaml", ".github/workflows/ci.yml", "pyproject.toml", "setup.cfg", "tsconfig.json", ".env.example", ".eslintrc", "Cargo.toml"]) assert.equal(classifyPath(p), "config", p);
    for (const p of ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "Cargo.lock", "poetry.lock", "go.sum", "src/main.rs", "lib/x.py", "cmd/main.go", "src/foo.ts", "Makefile"]) assert.equal(classifyPath(p), "code", p);
  });
});

describe("routeBuilder (#4394)", () => {
  it("risk: a built-in risk word or a declared review.risk_paths glob routes to the top model", () => {
    const r = routeBuilder({ contract: contract("src/auth/session.ts", "README.md"), topModel: "opus" });
    assert.deepEqual(r, { mode: "on", class: "risk", tier: "top", model: "opus", risk: ["src/auth/session.ts"] });
    const g = routeBuilder({ contract: contract("detect/rules.py"), riskPaths: ["detect/**"] });
    assert.deepEqual([g.class, g.tier, g.model, g.risk], ["risk", "top", null, ["detect/rules.py"]]);
    assert.equal(routeBuilder({ contract: contract("detect/rules.py") }).class, "small", "detection is not a built-in risk word");
  });
  it("docs-config-test, small and large classes", () => {
    assert.deepEqual(routeBuilder({ contract: contract("docs/a.md", "forge.yaml", "test/a.test.js"), topModel: "opus" }),
      { mode: "on", class: "docs-config-test", tier: "mid", model: DEFAULT_MID_MODEL, risk: [] });
    const s = routeBuilder({ contract: contract("src/a.js", "src/b.js", "test/a.test.js", "test/b.test.js"), cfg: { midModel: "haiku" } });
    assert.deepEqual([s.class, s.tier, s.model], ["small", "mid", "haiku"]);
    const l = routeBuilder({ contract: contract("src/a.js", "src/b.js", "src/c.js"), topModel: "opus" });
    assert.deepEqual([l.class, l.tier, l.model], ["large", "top", "opus"]);
    const lock = routeBuilder({ contract: contract("package.json", "package-lock.json") });
    assert.equal(lock.class, "small", "a lockfile change is code, not config");
  });
  it("mode off keeps the top tier but still reports the class", () => {
    const off = routeBuilder({ contract: contract("docs/a.md"), cfg: { mode: "off" }, topModel: "opus" });
    assert.deepEqual([off.mode, off.class, off.tier, off.model], ["off", "docs-config-test", "top", "opus"]);
  });
  it("escalates once, on validate rounds only, from the mid tier", () => {
    assert.deepEqual(ESCALATE_TRIGGERS, ["precheck", "ci_red", "merge_ci"]);
    const mid = { tier: "mid" };
    for (const t of ESCALATE_TRIGGERS) assert.equal(shouldEscalate(mid, false, t), true, t);
    for (const t of ["conformance", "review", "build", "recovery"]) assert.equal(shouldEscalate(mid, false, t), false, t);
    assert.equal(shouldEscalate(mid, true, "precheck"), false);
    assert.equal(shouldEscalate({ tier: "top" }, false, "precheck"), false);
    assert.equal(shouldEscalate(null, false, "precheck"), false);
  });
});

describe("provisionalRoute (#5810)", () => {
  const pre = (o = {}) => provisionalRoute({ topModel: "opus-b", ...o });
  it("no named files and no risk or size signal: unscoped, mid tier, with a reason", () => {
    const r = pre({ title: "Refactor foo parsing", labels: [{ name: "bug" }] });
    assert.deepEqual([r.class, r.tier, r.model], ["unscoped", "mid", DEFAULT_MID_MODEL]);
    assert.match(r.reason, /no named files/);
  });
  it("named docs/tests and few code files route mid; many code files are large (top)", () => {
    assert.deepEqual([pre({ namedFiles: ["docs/a.md", "test/a.test.js"] }).class, pre({ namedFiles: ["docs/a.md"] }).tier], ["docs-config-test", "mid"]);
    assert.deepEqual([pre({ namedFiles: ["src/a.js", "src/a.test.js"] }).class, pre({ namedFiles: ["src/a.js"] }).tier], ["small", "mid"]);
    const big = pre({ namedFiles: ["src/a.js", "src/b.js", "src/c.js"] });
    assert.deepEqual([big.class, big.tier, big.model], ["large", "top", "opus-b"]);
  });
  it("risk domains start top: title word, label, named path, declared risk_paths glob", () => {
    for (const o of [{ title: "Fix stripe checkout double charge" }, { labels: [{ name: "security" }] }, { namedFiles: ["src/auth/login.js"] }, { namedFiles: ["lib/x.js"], riskPaths: ["lib/**"] }]) {
      const r = pre(o);
      assert.deepEqual([r.class, r.tier, r.model], ["risk", "top", "opus-b"], JSON.stringify(o));
      assert.ok(r.risk.length);
    }
  });
  it("session/token in a title alone is not a risk signal (common prose); in a path it still is", () => {
    assert.equal(pre({ title: "Route the builder before the first session; count tokens" }).tier, "mid");
    assert.equal(pre({ namedFiles: ["src/session/store.js"] }).class, "risk");
  });
  it("a size:L label or a prior attempt starts top; routing off keeps top", () => {
    assert.deepEqual([pre({ labels: ["size:L"] }).class, pre({ labels: ["size:L"] }).tier], ["large", "top"]);
    assert.deepEqual([pre({ prior: true }).reason, pre({ prior: true }).tier], ["prior attempt", "top"]);
    const off = pre({ cfg: { mode: "off" } });
    assert.deepEqual([off.tier, off.model, off.reason], ["top", "opus-b", "routing off"]);
  });
});

describe("floorRoute (#5810)", () => {
  const top = "opus-b";
  it("a contract route may upgrade the provisional tier", () => {
    const r = floorRoute(routeBuilder({ contract: contract("src/a.js", "src/b.js", "src/c.js"), topModel: top }), provisionalRoute({ topModel: top }), top);
    assert.deepEqual([r.tier, r.change, r.pre.tier], ["top", "upgrade", "mid"]);
  });
  it("an issue risk signal floors a mid contract route at top (never a silent downgrade below risk policy)", () => {
    const r = floorRoute(routeBuilder({ contract: contract("docs/a.md"), topModel: top }), provisionalRoute({ title: "Billing docs", topModel: top }), top);
    assert.deepEqual([r.class, r.tier, r.model, r.floor, r.change], ["risk", "top", top, "pre_route_risk", "same"]);
    assert.ok(r.risk.includes("title:payments"));
  });
  it("a non-risk top provisional route (large, prior attempt) may still route the build mid, as before", () => {
    const r = floorRoute(routeBuilder({ contract: contract("docs/a.md"), topModel: top }), provisionalRoute({ prior: true, topModel: top }), top);
    assert.deepEqual([r.tier, r.change, r.floor], ["mid", "downgrade", undefined]);
  });
  it("no provisional route (resumed past the contract): the contract route unchanged", () => {
    const base = routeBuilder({ contract: contract("docs/a.md"), topModel: top });
    assert.deepEqual(floorRoute(base, null, top), base);
  });
});

describe("builder_model_tier pin (#6207)", () => {
  const big = { deliverables: ["a.js", "b.js", "c.js", "d.js"].map((path) => ({ path })) };
  const risk = { deliverables: [{ path: "src/auth/login.js" }] };
  it("auto is the default routing; an unknown tier is auto", () => {
    assert.equal(routeBuilder({ contract: big }).tier, "top");
    assert.equal(parseBuilderRouting({ tier: "bogus" }).tier, "auto");
  });
  it("mid pins a large lane to mid but never a risk lane", () => {
    assert.equal(routeBuilder({ contract: big, cfg: { tier: "mid" } }).tier, "mid");
    assert.equal(routeBuilder({ contract: risk, cfg: { tier: "mid" } }).tier, "top");
    assert.equal(provisionalRoute({ title: "x", namedFiles: ["a.js", "b.js", "c.js"], cfg: { tier: "mid" } }).tier, "mid");
  });
  it("top pins every lane to top", () => {
    assert.equal(routeBuilder({ contract: { deliverables: [{ path: "docs/a.md" }] }, cfg: { tier: "top" } }).tier, "top");
    assert.equal(provisionalRoute({ title: "x", namedFiles: ["docs/a.md"], cfg: { tier: "top" } }).tier, "top");
  });
});

describe("unknown class: no deliverable paths yet", () => {
  it("is unknown, never large; the tier comes from the issue signals", () => {
    const a = routeBuilder({ contract: { deliverables: [] } }), b = routeBuilder({});
    assert.deepEqual([a.class, a.tier, b.class, b.tier], ["unknown", "mid", "unknown", "mid"]);
    assert.deepEqual([routeBuilder({ issue: { labels: ["size:L"] }, topModel: "opus" }).tier], ["top"]);
    assert.equal(routeBuilder({ issue: { prior: true } }).tier, "top");
    const r = routeBuilder({ issue: { title: "foo breaks billing totals" }, topModel: "opus" });
    assert.deepEqual([r.class, r.tier, r.model], ["risk", "top", "opus"]);
    assert.equal(routeBuilder({ issue: { namedFiles: ["src/auth/login.js"] } }).class, "risk");
  });
  it("a frozen contract with paths decides the class, whatever the issue said; the floor keeps risk", () => {
    const pre = provisionalRoute({ title: "x" }); // unscoped, mid
    const r = floorRoute(routeBuilder({ contract: contract("src/a.js", "src/b.js", "src/c.js"), issue: { title: "x" } }), pre);
    assert.deepEqual([r.class, r.tier, r.change], ["large", "top", "upgrade"]);
    const d = routeBuilder({ contract: contract("docs/a.md"), issue: { labels: ["size:L"] } });
    assert.deepEqual([d.class, d.tier], ["docs-config-test", "mid"]);
  });
  it("mode off and pinned tiers still apply to unknown", () => {
    assert.equal(routeBuilder({ cfg: { mode: "off" } }).tier, "top");
    assert.equal(routeBuilder({ cfg: { tier: "top" } }).tier, "top");
  });
});

describe("large_ab arm", () => {
  const big = { deliverables: ["a.js", "b.js", "c.js", "d.js"].map((path) => ({ path })) };
  const risk = { deliverables: [{ path: "src/auth/login.js" }, { path: "b.js" }, { path: "c.js" }, { path: "d.js" }] };
  it("parses to 0..1; default and junk are off", () => {
    assert.deepEqual([undefined, "", "x", -1, 0, 0.3, "0.5", 7].map((v) => parseBuilderRouting({ largeAb: v }).largeAb), [0, 0, 0, 0, 0, 0.3, 0.5, 1]);
  });
  it("off by default: no arm, large stays top", () => {
    const r = routeBuilder({ contract: big, seed: "r#1" });
    assert.deepEqual([r.tier, "arm" in r], ["top", false]);
  });
  it("is deterministic per seed, splits roughly by the share, and records the arm", () => {
    const cfg = { largeAb: 0.5 };
    const arm = (n) => routeBuilder({ contract: big, cfg, seed: `o/r#${n}`, topModel: "opus" });
    for (let n = 1; n <= 50; n++) assert.deepEqual(arm(n), arm(n));
    const rs = Array.from({ length: 400 }, (_, n) => arm(n));
    const mid = rs.filter((r) => r.arm === "mid");
    assert.ok(mid.length > 140 && mid.length < 260, `mid share ${mid.length}/400`);
    assert.ok(mid.every((r) => r.tier === "mid" && r.model === DEFAULT_MID_MODEL && r.class === "large"));
    assert.ok(rs.filter((r) => r.arm === "top").every((r) => r.tier === "top" && r.model === "opus"));
    assert.equal(inLargeAb("x", 1), true); assert.equal(inLargeAb("x", 0), false); assert.equal(inLargeAb("", 1), false);
  });
  it("a share of 1 routes every large lane to mid", () => {
    assert.equal(routeBuilder({ contract: big, cfg: { largeAb: 1 }, seed: "o/r#9" }).arm, "mid");
  });
  it("never touches risk, small, unknown, off, or pinned lanes", () => {
    const cfg = { largeAb: 1 };
    assert.deepEqual([routeBuilder({ contract: risk, cfg, seed: "s" }).tier, "arm" in routeBuilder({ contract: risk, cfg, seed: "s" })], ["top", false]);
    assert.equal("arm" in routeBuilder({ contract: contract("src/a.js"), cfg, seed: "s" }), false);
    assert.equal("arm" in routeBuilder({ cfg, seed: "s" }), false);
    assert.equal(routeBuilder({ contract: big, cfg: { ...cfg, mode: "off" }, seed: "s" }).tier, "top");
    assert.equal("arm" in routeBuilder({ contract: big, cfg: { ...cfg, tier: "top" }, seed: "s" }), false);
  });
});
