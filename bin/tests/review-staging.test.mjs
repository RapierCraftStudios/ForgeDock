// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// forgedock review-staging (#4358): pre-dispatch flow; (#4359) post-dispatch --finalize / --summary; in-memory gh / script runner / fs.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { scopeSection, reviewStagingFromCli, parseArgs, renderBrief, buildManifest, stagingVerdict, classifyChecks, cancelOnlyChecks, requiredSet, readConfig, CI_EXCLUDED_CHECKS, ciState, settleStuckChecks, ciNotGreen } from "../review-staging.mjs";

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const FROM = "fedcba9876543210fedcba9876543210fedcba98";
const SD = "/sd";
const CTX = `${SD}/review-ctx-42.json`;
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

function ctxJson(o = {}) {
  return {
    schema_version: 1, status: "OK", blockers: [],
    pr: { number: 42, title: "Release 9.9.9" },
    classification: { services: ["cli"] },
    config: { project_name: "Proj", project_context: "ctx", domains: { infra: "infra ctx" } },
    churn_context: "churn", index_slices: { infrastructure: "idx" }, broken_assumptions: ["drift in ci.yml"],
    roster: { tier: "medium", reason: "61-150 lines", agents: ["security", "infra"] },
    templates: { source: "plugin_root", base: "/tpl", monolithic_catalog: "" },
    slices: { security: { paths: ["a.js", "b.js"], diff_file: "/slice-security.diff" }, infra: { paths: [".github/workflows/ci.yml"], diff_file: "/slice-infra.diff" } },
    full_files: ["a.js", "b.js"],
    ...o,
  };
}

/** World: files, gh calls, script calls. `o.gate`/`o.prepare` choose script outcomes, `o.bundlePrs` the bundle file. */
function world(o = {}) {
  const w = { files: { "/repo/forge.yaml": "project:\n  owner: o\n  repo: r\nbranches:\n  default: main\n  staging: staging\n", "/tpl/protocols.md": "PROTO [PR_NUMBER]", "/tpl/security.md": "SEC pr=[PR_NUMBER] sha=[REVIEW_SHA] short=[REVIEW_SHA_SHORT] dom=[AGENT_DOMAIN] files=[FILE_LIST] slice=[DOMAIN_DIFF_SLICE] keep=[UNKNOWN_KEY]", "/tpl/infra.md": "INFRA [DOMAIN_CONTEXT] [INDEX_SLICE] [CHURN_CONTEXT] [PROJECT_NAME]", "/slice-security.diff": "+ x = '[PR_NUMBER]'", "/slice-infra.diff": "+ run: x", ...(o.files ?? {}) }, gh: [], scripts: [], out: [], err: [] };
  w.io = {
    root: "/install", cwd: "/repo", env: { FORGE_SCRATCHPAD: SD, FORGE_RUN_KEY: "rk", ...(o.env ?? {}) },
    gh: async (a) => {
      w.gh.push(a);
      const k = a.slice(0, 2).join(" ");
      if (k === "pr list") return o.openPr ?? "42\n";
      if (k === "pr view" && a.includes("headRefName,isCrossRepository")) { if (o.headRefErr) throw new Error(o.headRefErr); return `${o.headRef ?? "staging"} ${o.cross ?? false}\n`; }
      if (k === "pr view") return `${o.head ?? HEAD}\n`;
      if (k === "pr comment") return "";
      if (a[0] === "api" && a.join(" ").includes("FORGE:SELFTEST")) { if (o.selftestErr) throw new Error(o.selftestErr); const row = (b) => JSON.stringify({ body: b, author_association: "OWNER", user: { login: "m", type: "User" } }); return o.selftest === undefined ? `${row(`<!-- FORGE:SELFTEST result=pass sha=${o.head ?? HEAD} step=none -->`)}\n` : o.selftest.split("\n").filter(Boolean).map((l) => row(JSON.parse(l))).join("\n"); }
      if (a[0] === "api" && a.join(" ").includes("/rules/branches")) return "";
      if (a[0] === "api" && a.join(" ").includes("required_status_checks")) { if (o.required) return JSON.stringify({ contexts: o.required }); throw new Error("HTTP 404 Not Found"); }
      if (a[0] === "api") return o.priorRoutes ?? "0\n";
      if (k === "issue list") return JSON.stringify(a.includes("open") ? [{ number: 7, title: "bug (PR #42)", body: "" }, { number: 8, title: "bug (PR #420)", body: "" }] : []);
      throw new Error(`unexpected gh ${a.join(" ")}`);
    },
    run: async (cmd, args, opts) => {
      if (cmd === "gh") { w.gh.push(args); return { code: o.ciCode ?? 0, stdout: o.ci ?? "[]", stderr: "" }; } // pre-dispatch CI read
      const script = args[0].split("/").pop(), sub = args[1];
      w.scripts.push({ script, sub, args, env: opts.env });
      if (script === "review-staging-pre.sh" && sub === "bundle") { w.files[`${SD}/42_bundle-prs.txt`] = o.bundlePrs ?? "5\n"; return { code: 0, stdout: "PRs in staging→main bundle: 5", stderr: "" }; }
      if (script === "review-staging-pre.sh" && sub === "gate") return o.gate ?? { code: 0, stdout: "✅ Open review-finding gate: PASSED\nRESULT: PASS\n", stderr: "" };
      if (script === "review-staging-pre.sh" && sub === "scope") { w.files[`${SD}/42_scope.json`] = JSON.stringify(o.scope ?? { scope_mode: "scoped", reviewed_pr_count: 1, reviewed_commits: ["c1"], unreviewed_commits: ["c2"], unreviewed_files: ["b.js"], cross_pr_files: [], deploy_wiring_files: [".github/workflows/ci.yml"] }); return { code: 0, stdout: "SCOPE_MODE=scoped reviewed_prs=1", stderr: "" }; }
      if (script === "review-prepare.sh") {
        const p = o.prepare ?? { code: 0, ctx: ctxJson() };
        if (p.ctx) w.files[CTX] = JSON.stringify(p.ctx);
        return { code: p.code, stdout: "", stderr: "" };
      }
      throw new Error(`unexpected script ${script}`);
    },
    readFile: (p) => { if (p in w.files) return w.files[p]; if (p.startsWith(REPO_ROOT)) return readFileSync(p, "utf8"); throw new Error(`ENOENT ${p}`); },
    writeFile: (p, s) => { w.files[p] = s; },
    mkdir: () => {},
    out: (s) => w.out.push(s), err: (s) => w.err.push(s),
  };
  return w;
}

const comments = (w) => w.gh.filter((a) => a[0] === "pr" && a[1] === "comment").map((a) => a[a.indexOf("--body") + 1]);

describe("review-staging args", () => {
  it("accepts a number, a PR URL, --thorough and --json", () => {
    assert.deepEqual(parseArgs(["42"]), { pr: 42, thorough: false, json: false, mode: "pre", testGateOutput: null, notesDropped: 0, filed: [], delta: null, domain: null, bodyFile: null, allowCiPending: false, gateOnly: false });
    assert.equal(parseArgs(["https://github.com/o/r/pull/77", "--json"]).pr, 77);
    assert.equal(parseArgs([]).pr, null);
    assert.equal(parseArgs(["--thorough"]).thorough, true);
  });
  it("rejects a short --delta SHA, --delta outside the pre-dispatch or with --thorough, unknown flags and garbage with exit 2", async () => {
    for (const argv of [["42", "--delta", "abc"], ["42", "--delta"], ["42", "--delta", FROM.toUpperCase()], ["42", "--delta", FROM, "--thorough"], ["--delta", FROM, "--finalize", "--test-gate-output", "x"],
      ["--summary", "--delta", FROM], ["--bogus"], ["4x2"], ["42", "43"]]) {
      const w = world();
      assert.equal(await reviewStagingFromCli(argv, w.io), 2, argv.join(" "));
      assert.equal(w.gh.length, 0);
    }
  });
});

describe("review-staging flow", () => {
  it("retries a transient failure of the route comment post", async () => {
    const w = world({ env: { FORGE_GH_RETRY_SLEEP: "0" } });
    let fails = 2;
    w.io.gh = ((orig) => async (args) => { if (args[0] === "pr" && args[1] === "comment" && fails-- > 0) { w.gh.push(args); throw new Error("boom"); } return orig(args); })(w.io.gh);
    assert.equal(await reviewStagingFromCli(["42"], w.io), 0, w.err.join("\n"));
    assert.equal(comments(w).length, 3);
    assert.match(comments(w)[2], /FORGE:REVIEW_ROUTE/);
  });

  it("posts the unchanged route marker, writes one brief per roster domain and lists exactly those", async () => {
    const w = world();
    assert.equal(await reviewStagingFromCli(["42"], w.io), 0, w.err.join("\n"));
    assert.deepEqual(comments(w), [`<!-- FORGE:REVIEW_ROUTE mode=staging-deploy spec=review-pr-staging.md sha=${HEAD.slice(0, 7)} -->`]);
    assert.equal(w.files[`${SD}/staging_pr_number.rk`], "42\n");
    assert.equal(w.files[`${SD}/42_launched_review_agents`], "security\ninfra\n", "launched file is generated from the manifest");
    const man = JSON.parse(w.files[`${SD}/42_review_manifest.json`]);
    assert.equal(man.head, HEAD);
    assert.deepEqual(man.agents.map((x) => [x.domain, x.brief]), [["security", `${SD}/review-staging-42/brief-security.md`], ["infra", `${SD}/review-staging-42/brief-infra.md`]], "manifest names = brief file names");
    for (const x of man.agents) assert.ok(w.files[`${SD}/42_launched_review_agents`].split("\n").includes(x.domain) && w.files[x.brief].includes(`<!-- FORGE:REVIEW-AGENT:${x.domain} -->`) && x.brief.endsWith(`brief-${x.domain}.md`), x.domain);
    assert.equal(w.files[`${SD}/42_launched_review_agents.head`], `${HEAD}\n`);
    assert.equal(w.files[`${SD}/42_launched_review_agents.${HEAD}`], "security\ninfra\n", "per-head launched list survives a later dispatch (#6923)");
    assert.deepEqual(w.scripts.map((s) => s.sub && s.script === "review-staging-pre.sh" ? s.sub : s.script), ["bundle", "gate", "scope", "review-prepare.sh"]);
    const prep = w.scripts.find((s) => s.script === "review-prepare.sh").args;
    for (const f of ["--no-delta", "--build-gate", "advisory", "--out", CTX]) assert.ok(prep.includes(f), f);
    assert.equal(w.scripts[0].env.FORGEDOCK_HOME, "/install");
    const dispatch = w.out[0].split("\n").filter((l) => l.startsWith("DISPATCH "));
    assert.deepEqual(dispatch, [`DISPATCH security ${SD}/review-staging-42/brief-security.md`, `DISPATCH infra ${SD}/review-staging-42/brief-infra.md`]);
    const sec = w.files[`${SD}/review-staging-42/brief-security.md`];
    assert.match(sec, /^PROTO 42/);
    assert.ok(sec.includes(`sha=${HEAD} short=${HEAD.slice(0, 7)} dom=security files=a.js b.js`));
    assert.ok(sec.includes("slice=+ x = '[PR_NUMBER]'"), "a substituted value is never rescanned");
    assert.ok(sec.includes("keep=[UNKNOWN_KEY]"), "an unsupplied placeholder stays visible");
    assert.ok(sec.includes(`<!-- FORGE:REVIEW-AGENT:security -->`) && sec.includes(`Reviewed-SHA: ${HEAD}`));
    assert.ok(sec.includes("SCOPE_MODE=scoped") && sec.includes("UNREVIEWED_COMMITS: c2") && sec.includes("DEPLOY_WIRING_FILES: .github/workflows/ci.yml"));
    assert.ok(sec.includes("drift in ci.yml") && sec.includes("Read-only git rule"));
    assert.ok(w.files[`${SD}/review-staging-42/brief-infra.md`].startsWith("PROTO 42\n\n---\n\nINFRA infra ctx idx churn Proj"));
  });

  it("references a large diff slice by file instead of inlining it, keeping the brief bounded (#4573)", async () => {
    const big = "+ line of a very large diff\n".repeat(5000);
    const w = world({ files: { "/slice-security.diff": big } });
    assert.equal(await reviewStagingFromCli(["42"], w.io), 0, w.err.join("\n"));
    const sec = w.files[`${SD}/review-staging-42/brief-security.md`];
    assert.ok(sec.includes("slice=(diff slice too large to inline") && sec.includes("/slice-security.diff"));
    assert.ok(!sec.includes("very large diff") && sec.length < 4000, `brief is ${sec.length} chars`);
  });

  it("resolves the open staging->main PR when none is given and carries prior findings on re-entry", async () => {
    const w = world({ priorRoutes: "1\n0\n" });
    assert.equal(await reviewStagingFromCli([], w.io), 0, w.err.join("\n"));
    assert.ok(w.gh.some((a) => a[0] === "pr" && a[1] === "list" && a.includes("staging") && a.includes("main")));
    const sec = w.files[`${SD}/review-staging-42/brief-security.md`];
    assert.ok(sec.includes("#7: bug (PR #42)") && !sec.includes("#8:"), "anchored PR filter");
  });

  it("stops with exit 1 when no open staging PR exists", async () => {
    const w = world({ openPr: "\n" });
    assert.equal(await reviewStagingFromCli([], w.io), 1);
    assert.equal(comments(w).length, 0);
  });

  it("fails closed on an unresolved head SHA: no marker, no scripts", async () => {
    const w = world({ head: "n/a" });
    assert.equal(await reviewStagingFromCli(["42"], w.io), 1);
    assert.equal(comments(w).length, 0);
    assert.equal(w.scripts.length, 0);
    assert.match(w.err.join("\n"), /BLOCKED/);
  });

  it("an empty bundle PR set stops before the gate (forge#4470)", async () => {
    for (const bundlePrs of ["", "\n", "x\n"]) {
      const w = world({ bundlePrs });
      assert.equal(await reviewStagingFromCli(["42"], w.io), 1);
      assert.deepEqual(w.scripts.map((s) => s.sub), ["bundle"]);
      assert.match(w.err.join("\n"), /bundle PR set is empty/);
      assert.equal(w.out.length, 0);
    }
  });

  it("a blocked gate stops before scope, prepare and briefs", async () => {
    const w = world({ gate: { code: 1, stdout: "⛔ DEPLOY BLOCKED\nRESULT: BLOCK DEPLOY\n", stderr: "" } });
    assert.equal(await reviewStagingFromCli(["42"], w.io), 1);
    assert.deepEqual(w.scripts.map((s) => s.sub), ["bundle", "gate"]);
    assert.ok(!Object.keys(w.files).some((p) => p.includes("brief-")));
    assert.match(w.err.join("\n"), /RESULT: BLOCK DEPLOY/);
    assert.equal(w.out.length, 0);
  });

  it("a BLOCKED prepare stops with its blockers and writes no briefs", async () => {
    const w = world({ prepare: { code: 3, ctx: { status: "BLOCKED", blockers: ["no templates"] } } });
    assert.equal(await reviewStagingFromCli(["42"], w.io), 1);
    assert.match(w.err.join("\n"), /BLOCKER: no templates[\s\S]*REVIEW_RESULT: status: BLOCKED/);
    assert.ok(!Object.keys(w.files).some((p) => p.includes("brief-")));
  });

  it("a missing persona template is BLOCKED, never an inline review", async () => {
    const w = world({ prepare: { code: 0, ctx: ctxJson({ roster: { tier: "small", reason: "", agents: ["security", "billing"] } }) } });
    assert.equal(await reviewStagingFromCli(["42"], w.io), 1);
    assert.match(w.err.join("\n"), /persona template for billing not found/);
  });

  it("a scope failure widens to full scope", async () => {
    const w = world({ scope: null });
    w.io.run = ((orig) => async (cmd, args, opts) => (args[1] === "scope" ? { code: 1, stdout: "", stderr: "x" } : orig(cmd, args, opts)))(w.io.run);
    assert.equal(await reviewStagingFromCli(["42"], w.io), 0);
    assert.match(w.out[0], /SCOPE_MODE=full/);
  });

  it("--json prints one object with the dispatch list; --thorough reaches prepare", async () => {
    const w = world();
    assert.equal(await reviewStagingFromCli(["42", "--json", "--thorough"], w.io), 0);
    const m = JSON.parse(w.out[0]);
    assert.equal(m.pr, 42);
    assert.equal(m.headSha, HEAD);
    assert.deepEqual(m.briefs.map((b) => b.domain), ["security", "infra"]);
    assert.ok(w.scripts.find((s) => s.script === "review-prepare.sh").args.join(" ").includes("--thorough true"));
  });

  it("builds briefs from the shipped persona templates (marker contract intact)", async () => {
    const base = `${REPO_ROOT}commands/review-pr-agents`;
    const w = world({ files: { "/slice-security.diff": "+ y" }, prepare: { code: 0, ctx: ctxJson({ templates: { source: "plugin_root", base } }) } });
    assert.equal(await reviewStagingFromCli(["42"], w.io), 0, w.err.join("\n"));
    const sec = w.files[`${SD}/review-staging-42/brief-security.md`];
    assert.ok(sec.includes("FORGE:REVIEW-AGENT:") && sec.includes(`Reviewed-SHA: ${HEAD}`));
    assert.ok(!sec.includes("[REVIEW_SHA]") && !sec.includes("[PR_NUMBER]") && !sec.includes("[AGENT_DOMAIN]"));
  });
});

describe("review-staging release gate (#4865)", () => {
  const SANDBOX = { "/repo/forge.yaml": "project:\n  owner: o\n  repo: r\nbranches:\n  default: main\n  staging: staging\nselftest:\n  sandbox_repo: o/sandbox\n" };
  const run = async (o) => { const w = world({ ...o, files: { ...SANDBOX, ...(o.files ?? {}) } }); const r = await reviewStagingFromCli(["42"], w.io); return { w, r }; };
  it("without selftest.sandbox_repo the gate is skipped: no marker needed, and the skip is printed", async () => {
    const w = world({ selftest: "" });
    assert.equal(await reviewStagingFromCli(["42"], w.io), 0, w.err.join("\n"));
    assert.ok(w.scripts.length > 0);
    assert.match(w.err.join("\n"), /SELFTEST: skipped \(selftest\.sandbox_repo not set/);
    assert.ok(!w.gh.some((a) => a[0] === "api" && a.join(" ").includes("FORGE:SELFTEST")), "marker not read");
  });
  it("stops BLOCKED without a FORGE:SELFTEST marker and reviews nothing", async () => {
    const { w } = await run({ selftest: "" });
    assert.match([...w.out, ...w.err].join("\n"), /REVIEW_RESULT: status: BLOCKED, blocker: no FORGE:SELFTEST/);
    assert.equal(w.scripts.length, 0);
    assert.ok(!w.gh.some((a) => a[0] === "pr" && a[1] === "comment"), "no route marker posted");
  });
  it("stops BLOCKED on a failing or stale marker", async () => {
    const fail = await run({ selftest: JSON.stringify(`<!-- FORGE:SELFTEST result=fail sha=${HEAD} step=add -->`) + "\n" });
    assert.match([...fail.w.out, ...fail.w.err].join("\n"), /failed at step add/);
    const stale = await run({ selftest: JSON.stringify(`<!-- FORGE:SELFTEST result=pass sha=${FROM} step=none -->`) + "\n" });
    assert.match([...stale.w.out, ...stale.w.err].join("\n"), /not the PR head/);
  });
  it("an unreadable marker list stops BLOCKED with its own reason, not 'no marker'", async () => {
    const { w } = await run({ selftestErr: "HTTP 502" });
    const all = [...w.out, ...w.err].join("\n");
    assert.match(all, /could not read the FORGE:SELFTEST markers of PR #42 \(HTTP 502\)/);
    assert.equal(w.scripts.length, 0);
  });
  it("a sandbox_repo that names no repo (null, ~, false) leaves the gate off", async () => {
    for (const v of ["null", "~", "false"]) {
      const w = world({ selftest: "", files: { "/repo/forge.yaml": `project:\n  owner: o\n  repo: r\nbranches:\n  default: main\n  staging: staging\nselftest:\n  sandbox_repo: ${v}\n` } });
      assert.equal(await reviewStagingFromCli(["42"], w.io), 0, `${v}: ${w.err.join("\n")}`);
      assert.match(w.err.join("\n"), new RegExp(`SELFTEST: skipped \\(selftest\\.sandbox_repo "${v}" is not an owner/repo`));
    }
  });
  it("proceeds with a passing marker for the head", async () => {
    const { w } = await run({});
    assert.ok(w.scripts.length > 0);
  });
});

describe("review-staging helpers", () => {
  it("renderBrief substitutes in one pass", () => {
    assert.equal(renderBrief("[A] [B] [C]", { A: "[B]", B: "b" }), "[B] b [C]");
  });
  it("buildManifest names every brief and the launched-agents file", () => {
    const t = buildManifest({ pr: 1, headSha: HEAD, gate: "PASS", scopeMode: "full", tier: "small", reason: "", contextFile: "/c", launchedFile: "/l", briefs: [{ domain: "security", path: "/b" }] });
    assert.match(t, /^DISPATCH security \/b$/m);
    assert.match(t, /already recorded in \/l/);
  });
  it("is codebase-agnostic: no repo-specific paths", () => {
    const src = readFileSync(new URL("../review-staging.mjs", import.meta.url), "utf8");
    for (const s of ["services/", "web/src", "AlterLab", "alterlab"]) assert.ok(!src.includes(s), s);
  });
});

/** Post-dispatch world: the pre-dispatch already left its state files in $SD. */
function postWorld(o = {}) {
  const findings = o.findings ?? [{ id: "SEC-1", severity: "MEDIUM", confidence: "LIKELY" }];
  const items = o.items ?? [
    { id: "SEC-1", action: "file", title: "x leaks (review finding — PR #42)", labels: ["review-finding", "priority:p2"], milestone: "", batchable: false, regression_of: null, file: "a.js", line: "3", severity: "MEDIUM", agent: "security" },
    { id: "SEC-2", action: "skip-dedup", title: "dup", dedup_of: 99 },
  ];
  const w = {
    gh: [], scripts: [], out: [], err: [], removed: [],
    files: {
      "/repo/forge.yaml": "project:\n  owner: o\n  repo: r\nbranches:\n  default: main\n  staging: staging\n",
      [`${SD}/staging_pr_number.rk`]: "42\n", [`${SD}/42_bundle-prs.txt`]: "5\n6\n", [CTX]: JSON.stringify(ctxJson()),
      [`${SD}/42_scope.json`]: JSON.stringify(o.scope ?? { scope_mode: "scoped", reviewed_pr_count: 1, unreviewed_commits: ["c2"], unreviewed_files: ["b.js"], cross_pr_files: ["a.js"], deploy_wiring_files: ["b.js"] }),
      ...(o.files ?? {}),
    },
  };
  const OUT = `${SD}/review-finalize-42`;
  w.io = {
    root: "/install", cwd: "/repo", env: { FORGE_SCRATCHPAD: SD, FORGE_RUN_KEY: "rk", ...(o.env ?? {}) },
    gh: async (a) => {
      w.gh.push(a);
      const k = a.slice(0, 2).join(" ");
      if (k === "pr view") return a.includes("headRefName") ? "staging\n" : `${o.head ?? HEAD}\n`;
      if (k === "pr comment") { if (o.commentFails) throw new Error("boom"); return ""; }
      if (k === "label create") return "";
      if (o.protectionErr && a[0] === "api") throw new Error(o.protectionErr);
      if (a[0] === "api" && a.includes("--paginate")) return ""; // rulesets: none
      if (k === "api repos/o/r/branches/main/protection/required_status_checks" && o.required) return JSON.stringify({ contexts: o.required });
      if (k === "pr list") return "42\n";
      throw new Error(`unexpected gh ${a.join(" ")}`);
    },
    run: async (cmd, args, opts) => {
      if (cmd === "gh") { w.gh.push(args); if (o.ciFn) return o.ciFn(args); return { code: o.ciCode ?? 0, stdout: o.ci ?? "[]", stderr: "" }; }
      const script = args[0].split("/").pop(), sub = args[1];
      w.scripts.push({ script, sub, args, env: opts.env });
      if (script === "review-staging-post.sh" && sub === "delivery") return o.delivery ?? { code: 0, stdout: "DELIVERY: OK (2/2 ...)", stderr: "" };
      if (script === "review-staging-post.sh" && sub === "test-gate") {
        const t = o.testGate ?? { code: 0, verdict: "SKIP", reason: "SKIP — no runtime tests ran" };
        if (t.verdict != null) { w.files[`${SD}/42_test_gate_verdict`] = `${t.verdict}\n`; w.files[`${SD}/42_test_gate_reason`] = `${t.reason}\n`; }
        return { code: t.code, stdout: t.code ? "RESULT: BLOCK DEPLOY" : "", stderr: "" };
      }
      if (script === "review-finalize.sh") {
        if (o.rfFail?.sub === sub) return { code: o.rfFail.code, stdout: o.rfFail.code === 3 ? "REVIEW_RESULT: status: BLOCKED, blocker: x" : "", stderr: "" };
        if (sub === "extract") { w.files[`${OUT}/findings.json`] = JSON.stringify({ findings }); return { code: 0, stdout: `FINDINGS_KEPT=${findings.length}\nFINDINGS_DROPPED_STALE=1\nFINDINGS_PREEXISTING=0\nNOTES_DEMOTED_NO_SCENARIO=0\nAGENTS_WITHOUT_BLOCK=${o.withoutBlock ?? ""}\n`, stderr: "" }; }
        if (sub === "classify") { w.files[`${OUT}/note-list.txt`] = "- QA-1 nit (capped)\n"; w.files[`${OUT}/note-disposition.md`] = "<!-- FORGE:NOTE_DISPOSITION: out_of_scope=2 scope=scoped -->"; return { code: 0, stdout: "FINDINGS_FILED=1\nNOTES_LISTED=1\nNOTES_CAPPED=1\nNOTES_REFLAG=0\n", stderr: "" }; }
        if (sub === "file-prepare") { w.files[`${OUT}/worklist.json`] = JSON.stringify({ items }); return { code: 0, stdout: "FINDINGS_TO_FILE=1", stderr: "" }; }
      }
      if (script === "cost-report.sh") return { code: 0, stdout: "| v | cost |", stderr: "" };
      if (script === "forgedock.mjs") return { code: 1, stdout: "", stderr: "no auth" };
      throw new Error(`unexpected script ${script} ${sub}`);
    },
    readFile: (p) => { if (p in w.files) return w.files[p]; throw new Error(`ENOENT ${p}`); },
    writeFile: (p, s) => { w.files[p] = s; },
    rm: (p) => { w.removed.push(p); delete w.files[p]; },
    mkdir: () => {},
    out: (s) => w.out.push(s), err: (s) => w.err.push(s),
  };
  return w;
}
const FIN = ["--finalize", "--test-gate-output", "tg.txt"];
const rfCalls = (w) => w.scripts.filter((s) => s.script === "review-finalize.sh");
const flagOf = (args, f) => args[args.indexOf(f) + 1];

describe("review-staging post-dispatch args", () => {
  it("parses --finalize/--summary and their options", () => {
    assert.deepEqual(parseArgs(["42", ...FIN, "--notes-dropped", "2"]), { pr: 42, thorough: false, json: false, mode: "finalize", testGateOutput: "tg.txt", notesDropped: 2, filed: [], delta: null, domain: null, bodyFile: null, allowCiPending: false, gateOnly: false });
    assert.deepEqual(parseArgs(["--summary", "--filed", "101", "--filed", "#102,103"]).filed, [101, 102, 103]);
  });
  it("rejects bad combinations with exit 2 and touches nothing", async () => {
    for (const argv of [["--finalize"], ["--finalize", "--summary", "--test-gate-output", "x"], ["--summary", "--test-gate-output", "x"], ["--filed", "1"],
      ["--finalize", "--test-gate-output"], ["--finalize", "--test-gate-output", "x", "--notes-dropped", "-1"], ["--summary", "--filed", "abc"], ["--summary", "--thorough"]]) {
      const w = postWorld();
      assert.equal(await reviewStagingFromCli(argv, w.io), 2, argv.join(" "));
      assert.equal(w.gh.length + w.scripts.length, 0, argv.join(" "));
    }
  });
});

describe("review-staging --finalize", () => {
  it("runs delivery, test gate, extract, classify (dry run then real) and file-prepare in order and prints the items to file", async () => {
    const w = postWorld();
    assert.equal(await reviewStagingFromCli([...FIN, "--notes-dropped", "1"], w.io), 0, w.err.join("\n"));
    assert.deepEqual(w.scripts.map((s) => `${s.script}:${s.sub}`), ["review-staging-post.sh:delivery", "review-staging-post.sh:test-gate", "review-finalize.sh:extract", "review-finalize.sh:classify", "review-finalize.sh:classify", "review-finalize.sh:file-prepare"]);
    const [del, tg] = w.scripts;
    assert.equal(flagOf(del.args, "--head"), HEAD);
    assert.equal(flagOf(del.args, "--pr"), "42", "PR comes from the run-keyed pointer");
    assert.equal(flagOf(tg.args, "--output"), "tg.txt");
    assert.equal(flagOf(tg.args, "--prs-file"), `${SD}/42_bundle-prs.txt`);
    assert.equal(del.env.FORGEDOCK_HOME, "/install");
    const [ex, dry, real] = rfCalls(w);
    assert.equal(flagOf(ex.args, "--context"), CTX);
    assert.ok(dry.args.includes("--dry-run") && !real.args.includes("--dry-run"));
    for (const c of [dry, real]) {
      assert.equal(flagOf(c.args, "--prior-prs"), "5 6");
      assert.equal(flagOf(c.args, "--auto-merge"), "false");
      assert.equal(flagOf(c.args, "--scope-files"), `${SD}/42_scope-files.txt`);
    }
    assert.equal(flagOf(real.args, "--notes-dropped"), "1");
    assert.equal(w.files[`${SD}/42_scope-files.txt`], "a.js\nb.js\n", "scoped set = cross-PR + unreviewed + deploy wiring, deduped");
    assert.ok(w.gh.some((a) => a[0] === "label" && a.includes("staging-review")));
    const out = w.out[0];
    assert.match(out, /^CODE_BRANCH=staging$/m);
    assert.match(out, /^NOTE - QA-1 nit \(capped\)$/m);
    assert.match(out, /^SKIP skip-dedup #99 dup$/m);
    const file = out.split("\n").filter((l) => l.startsWith("FILE "));
    assert.equal(file.length, 1);
    assert.equal(JSON.parse(file[0].slice(5)).title, "x leaks (review finding — PR #42)");
    assert.match(out, /OUT_OF_SCOPE=2/);
    assert.match(out, /--summary --filed/);
    const st = JSON.parse(w.files[`${SD}/42_finalize.json`]);
    assert.equal(st.head, HEAD);
    assert.equal(st.testGate.verdict, "SKIP");
    assert.equal(st.toFile.length, 1);
  });

  it("a full-scope review passes no --scope-files", async () => {
    const w = postWorld({ scope: { scope_mode: "full" } });
    assert.equal(await reviewStagingFromCli(FIN, w.io), 0, w.err.join("\n"));
    for (const c of rfCalls(w).filter((s) => s.sub === "classify")) assert.ok(!c.args.includes("--scope-files"));
    assert.ok(w.removed.includes(`${SD}/42_scope-files.txt`), "a stale scope file is removed");
  });

  it("an incomplete panel stops before the test gate and triage", async () => {
    const w = postWorld({ delivery: { code: 1, stdout: "REVIEW DELIVERY FAILURE: missing findings comment(s) for: infra", stderr: "" } });
    assert.equal(await reviewStagingFromCli(FIN, w.io), 1);
    assert.equal(w.scripts.length, 1);
    assert.match(w.err.join("\n"), /missing findings comment[\s\S]*RESULT: BLOCK DEPLOY/);
  });

  it("an unverifiable delivery (exit 2) stops with a rerun hint, not a re-dispatch", async () => {
    const w = postWorld({ delivery: { code: 2, stdout: "REVIEW DELIVERY UNVERIFIED: could not list PR comments after 4 attempt(s) (GitHub API error)", stderr: "" } });
    assert.equal(await reviewStagingFromCli(FIN, w.io), 1);
    assert.equal(w.scripts.length, 1);
    const err = w.err.join("\n");
    assert.match(err, /could not be verified[\s\S]*rerun --finalize[\s\S]*RESULT: BLOCK DEPLOY/);
    const blocked = err.split("\n").find((l) => l.startsWith("REVIEW_RESULT: status: BLOCKED"));
    assert.ok(blocked && !/re-dispatch each missing/.test(blocked), blocked);
  });

  it("a blocking test gate stops before triage", async () => {
    const w = postWorld({ testGate: { code: 1, verdict: "BLOCK", reason: "BLOCK (blocking posture, no override)" } });
    assert.equal(await reviewStagingFromCli(FIN, w.io), 1);
    assert.equal(rfCalls(w).length, 0);
    assert.match(w.err.join("\n"), /RESULT: BLOCK DEPLOY/);
  });

  it("--finalize refuses a moved head: no gate failure, no label, no panel scripts, points at --delta", async () => {
    const reviewed = "e".repeat(40);
    const w = postWorld({ files: { [CTX]: JSON.stringify(ctxJson({ pr: { number: 42, title: "t", review_sha: reviewed } })) } });
    assert.equal(await reviewStagingFromCli(FIN, w.io), 1);
    assert.match(w.out.concat(w.err).join("\n"), new RegExp(`run forgedock review-staging 42 --delta ${reviewed}`));
    assert.equal(w.scripts.length, 0);
    assert.equal(comments(w).length, 0);
    assert.ok(!w.gh.some((a) => a[0] === "label"));
  });

  it("a finding skipped as fixed-in-delta never blocks and is listed as fixed in delta", async () => {
    const w = postWorld({ findings: [{ id: "A-1", severity: "HIGH", confidence: "CONFIRMED", title: "gone" }], items: [{ id: "A-1", action: "skip-fixed-in-delta" }] });
    assert.equal(await reviewStagingFromCli(FIN, w.io), 0, w.err.join("\n"));
    const st = JSON.parse(w.files[`${SD}/42_finalize.json`]);
    assert.deepEqual(st.resolved.map((r) => r.id), ["A-1"]);
    w.gh.length = 0;
    assert.equal(await reviewStagingFromCli(["--summary"], w.io), 0, w.err.join("\n"));
    assert.match(comments(w)[0], /resolved \(excluded from the verdict\): HIGH A-1 gone \(fixed in delta\)/);
  });

  it("review-finalize exit 3 (BLOCKED) stops and files nothing", async () => {
    const w = postWorld({ rfFail: { sub: "classify", code: 3 } });
    assert.equal(await reviewStagingFromCli(FIN, w.io), 1);
    assert.ok(!rfCalls(w).some((s) => s.sub === "file-prepare"));
    assert.match(w.err.join("\n"), /REVIEW_RESULT: status: BLOCKED[\s\S]*RESULT: BLOCK DEPLOY/);
    assert.equal(w.out.length, 0);
  });

  it("an agent comment without a findings block is a delivery failure", async () => {
    const w = postWorld({ withoutBlock: "infra" });
    assert.equal(await reviewStagingFromCli(FIN, w.io), 1);
    assert.match(w.err.join("\n"), /no structured findings block from: infra/);
  });

  it("a missing review context is BLOCKED (the pre-dispatch did not run)", async () => {
    const w = postWorld({ files: { [CTX]: "" } });
    assert.equal(await reviewStagingFromCli(FIN, w.io), 1);
    assert.match(w.err.join("\n"), /review context .* missing/);
  });
});

describe("review-staging --summary", () => {
  async function finalized(o = {}) {
    const w = postWorld(o);
    assert.equal(await reviewStagingFromCli(FIN, w.io), 0, w.err.join("\n"));
    w.gh.length = 0; w.out.length = 0; w.err.length = 0;
    return w;
  }
  const posted = (w) => comments(w);

  it("clean: posts one summary with GATE_PASS (never GATE_FAILURE), the Test Gate row and the triage counts; never merges", async () => {
    const w = await finalized();
    assert.equal(await reviewStagingFromCli(["--summary", "--filed", "101"], w.io), 0, w.err.join("\n"));
    const b = posted(w);
    assert.equal(b.length, 1);
    assert.ok(b[0].startsWith("<!-- FORGE:GATE_PASS -->\n"));
    assert.ok(b[0].includes("<!-- FORGE:GATE_PASS:TYPE=staging-review|BUNDLE=5 6 -->"));
    assert.ok(!b[0].includes("FORGE:GATE_FAILURE"));
    assert.match(b[0], /\| \*\*Test Gate\*\* \| `SKIP` \| `SKIP — no runtime tests ran` \|/);
    assert.match(b[0], /\*\*Test Gate: SKIP\*\*/);
    assert.match(b[0], /findings_filed: 1 \(#101\); out_of_scope: 2/);
    assert.match(b[0], /deduped: deduped: #99/);
    assert.match(b[0], /SCOPE_MODE: scoped; reviewed_prs: 1; unreviewed_commits: 1; cross_pr_files: 1/);
    assert.match(b[0], /### Pipeline cost\n\| v \| cost \|/);
    assert.match(b[0], /Pipeline stats: unavailable/);
    assert.ok(!w.gh.some((a) => a.includes("merge")));
    assert.match(w.out[0], /^VERDICT: APPROVE FOR DEPLOY/);
  });

  it("an unreadable PR head branch fails closed: GATE_FAILURE, Feature acceptance BLOCK (#5394)", async () => {
    for (const read of [async () => { throw new Error("gh down"); }, async () => "\n"]) {
      const w = await finalized();
      const orig = w.io.gh;
      w.io.gh = async (a) => (a[0] === "pr" && a[1] === "view" && a.includes("headRefName") ? read() : orig(a));
      assert.equal(await reviewStagingFromCli(["42", "--summary"], w.io), 1);
      const b = posted(w);
      assert.equal(b.length, 1);
      assert.ok(b[0].startsWith("<!-- FORGE:GATE_FAILURE -->\n"));
      assert.ok(!b[0].includes("FORGE:GATE_PASS"));
      assert.match(b[0], /\| \*\*Feature acceptance\*\* \| `BLOCK` \| PR head branch unreadable/);
    }
  });

  for (const [name, o, verdict] of [
    ["a CONFIRMED CRITICAL", { findings: [{ severity: "CRITICAL", confidence: "CONFIRMED" }] }, "BLOCK DEPLOY"],
    ["a CONFIRMED HIGH", { findings: [{ severity: "high", confidence: "confirmed" }] }, "NEEDS FIXES FIRST"],
    ["failing CI", { ci: '[{"name":"build","bucket":"fail"},{"name":"lint","bucket":"cancel"}]' }, "BLOCK DEPLOY"],
    ["an unreadable CI result", { ci: "", ciCode: 1 }, "BLOCK DEPLOY"],
  ]) {
    it(`${name}: GATE_FAILURE, ${verdict}, exit 1`, async () => {
      const w = await finalized(o);
      assert.equal(await reviewStagingFromCli(["42", "--summary"], w.io), 1);
      const b = posted(w);
      assert.equal(b.length, 1);
      assert.ok(b[0].startsWith("<!-- FORGE:GATE_FAILURE -->\n") && b[0].includes("<!-- FORGE:GATE_FAILURE:TYPE=staging-review|BUNDLE=5 6 -->"));
      assert.ok(!b[0].includes("FORGE:GATE_PASS"));
      assert.match(b[0], new RegExp(`## Staging Review: ${verdict}`));
      assert.match(w.out[0], /RESULT: BLOCK DEPLOY/);
    });
  }

  it("a CONFIRMED HIGH whose filed issue is closed does not block; the summary lists it as resolved (#4569)", async () => {
    const w = await finalized({
      findings: [{ id: "INFRA-1", severity: "HIGH", confidence: "CONFIRMED", title: "DCO exemption only on staging" }],
      items: [{ id: "INFRA-1", action: "skip-resolved", title: "dco", dedup_of: 4564 }],
    });
    assert.equal(await reviewStagingFromCli(["--summary"], w.io), 0, w.err.join("\n"));
    const b = posted(w)[0];
    assert.ok(b.startsWith("<!-- FORGE:GATE_PASS -->\n"));
    assert.match(b, /\| Findings \| 0 CRITICAL \/ 0 HIGH \/ 0 MEDIUM \(CONFIRMED\) \| blocks at HIGH and above/);
    assert.match(b, /resolved \(excluded from the verdict\): HIGH INFRA-1 DCO exemption only on staging \(closed #4564\)/);
  });

  it("an open CONFIRMED HIGH still blocks next to a resolved one (#4569)", async () => {
    const w = await finalized({
      findings: [{ id: "A-1", severity: "HIGH", confidence: "CONFIRMED", title: "fixed" }, { id: "A-2", severity: "HIGH", confidence: "CONFIRMED", title: "open" }],
      items: [{ id: "A-1", action: "skip-resolved", dedup_of: 4564 }, { id: "A-2", action: "skip-dedup", dedup_of: 4565 }],
    });
    assert.equal(await reviewStagingFromCli(["--summary"], w.io), 1);
    assert.match(posted(w)[0], /Staging Review: NEEDS FIXES FIRST[\s\S]*1 CONFIRMED HIGH/);
  });

  it("a red gate-marker check alone does not block; any other red check still does", async () => {
    const red = (name) => JSON.stringify([{ name: "build", bucket: "pass" }, { name, bucket: "fail" }]);
    const w = await finalized({ ci: red("Check for FORGE gate markers") });
    assert.equal(await reviewStagingFromCli(["--summary"], w.io), 0, w.err.join("\n"));
    assert.match(posted(w)[0], /FORGE:GATE_PASS/);
    const w2 = await finalized({ ci: red("build-linux") });
    assert.equal(await reviewStagingFromCli(["--summary"], w2.io), 1);
    assert.match(posted(w2)[0], /FORGE:GATE_FAILURE[\s\S]*CI failing \(1 required/);
    const w3 = await finalized({ ci: "not json" });
    assert.equal(await reviewStagingFromCli(["--summary"], w3.io), 1);
  });

  it("only required checks block; other red checks are non-blocking warnings", async () => {
    const red = (...names) => JSON.stringify([{ name: "CI", bucket: "pass" }, ...names.map((name) => ({ name, bucket: "fail" }))]);
    const w = await finalized({ ci: red("lighthouse-hands"), required: ["CI"] });
    assert.equal(await reviewStagingFromCli(["--summary"], w.io), 0, w.err.join("\n"));
    assert.match(posted(w)[0], /FORGE:GATE_PASS[\s\S]*non-blocking warning: lighthouse-hands/);
    assert.match(w.out.join("\n"), /WARNING: 1 non-required check\(s\) red, non-blocking: lighthouse-hands/);
    const w2 = await finalized({ ci: red("CI", "lighthouse-hands"), required: ["CI"] });
    assert.equal(await reviewStagingFromCli(["--summary"], w2.io), 1);
    assert.match(posted(w2)[0], /FORGE:GATE_FAILURE[\s\S]*CI failing \(1 required/);
    const w3 = await finalized({ ci: red("lighthouse-hands") });
    assert.equal(await reviewStagingFromCli(["--summary"], w3.io), 1, "no readable required set: every red check blocks");
  });

  it("fails closed when the protection read is unreadable and gate.required_checks is set", async () => {
    const ck = [{ name: "CI", bucket: "pass" }, { name: "protected-e2e", bucket: "fail" }];
    // unreadable (403): the forge.yaml set alone must not demote the protection-required red check to a warning
    assert.deepEqual(classifyChecks(ck, requiredSet({ checks: [], unreadable: true }, ["CI"])), { blocking: 1, warnings: [] });
    // readable (a 404 is an answer): the union decides, other red checks stay warnings
    assert.deepEqual(classifyChecks(ck, requiredSet({ checks: [], unreadable: false }, ["CI"])), { blocking: 0, warnings: ["protected-e2e"] });
    // end to end: a 403 on the protection read still blocks a red check
    const red = JSON.stringify(ck);
    const w = await finalized({ ci: red, protectionErr: "gh: Resource not accessible by integration (HTTP 403)" });
    assert.equal(await reviewStagingFromCli(["--summary"], w.io), 1);
    assert.match(posted(w)[0], /FORGE:GATE_FAILURE[\s\S]*CI failing \(1 required/);
  });

  it("pass beats cancelled duplicate of the same check name", async () => {
    const ck = [{ name: "CI", bucket: "pass" }, { name: "CI", bucket: "cancel" }];
    assert.deepEqual(classifyChecks(ck, ["CI"]), { blocking: 0, warnings: [] });
    assert.deepEqual(cancelOnlyChecks(ck, ["CI"]), []);
    const w = await finalized({ ci: JSON.stringify(ck), required: ["CI"] });
    assert.equal(await reviewStagingFromCli(["--summary", "--json"], w.io), 0);
    assert.equal(w.gh.filter((a) => a[1] === "rerun").length, 0);
    assert.equal(JSON.parse(w.out.at(-1)).ciFailing, 0);
  });

  it("a cancel-only required check is rerun once, waited for, and counts only if it is still red", async () => {
    const link = "https://github.com/o/r/actions/runs/777/job/1";
    const run = (after) => {
      let reran = false;
      return { ciFn: (a) => {
        if (a[1] === "rerun") { reran = true; return { code: 0, stdout: "", stderr: "" }; }
        const b = !reran ? "cancel" : after;
        return { code: 0, stdout: JSON.stringify([{ name: "CI", bucket: b, link }, ...(b === "pass" ? [{ name: "CI", bucket: "cancel", link }] : [])]), stderr: "" };
      } };
    };
    for (const [after, ciFailing] of [["pass", 0], ["fail", 1]]) {
      const w = await finalized({ ...run(after), required: ["CI"] });
      w.io.sleep = async () => {};
      await reviewStagingFromCli(["--summary", "--json"], w.io);
      assert.deepEqual(w.gh.filter((a) => a[1] === "rerun"), [["run", "rerun", "777", "--failed", "-R", "o/r"]]);
      const d = JSON.parse(w.out.at(-1));
      assert.equal(d.ciFailing, ciFailing, after);
      assert.equal(d.ciCancelOnly, false);
    }
    const ck = [{ name: "CI", bucket: "cancel", link }, { name: "lint", bucket: "fail" }];
    assert.deepEqual(cancelOnlyChecks(ck, ["CI", "lint"]), [{ name: "CI", link }]);
  });

  it("#6014: a run already rerun twice is not rerun again and stays cancelled", async () => {
    const link = "https://github.com/o/r/actions/runs/777/job/1";
    const w = await finalized({ required: ["CI"], ciFn: (a) => a[1] === "view" ? { code: 0, stdout: JSON.stringify({ attempt: 3 }), stderr: "" } : { code: 0, stdout: JSON.stringify([{ name: "CI", bucket: "cancel", link }]), stderr: "" } });
    w.io.sleep = async () => {};
    assert.equal(await reviewStagingFromCli(["--summary", "--json"], w.io), 1);
    assert.equal(w.gh.filter((a) => a[1] === "rerun").length, 0);
    assert.equal(JSON.parse(w.out.at(-1)).ciCancelOnly, true);
  });

  it("a pending required check blocks (rerun poll timeout must not post GATE_PASS)", async () => {
    assert.deepEqual(classifyChecks([{ name: "CI", bucket: "pending" }], ["CI"]), { blocking: 1, warnings: [] });
    assert.deepEqual(classifyChecks([{ name: "CI", bucket: "pass" }, { name: "CI", bucket: "pending" }], ["CI"]), { blocking: 0, warnings: [] });
    assert.deepEqual(classifyChecks([{ name: "CI", bucket: "pass" }, { name: "e2e", bucket: "pending" }], ["CI"]), { blocking: 0, warnings: ["e2e"] });
    assert.deepEqual(classifyChecks([{ name: "forge/deploy-gate", bucket: "pending" }], []), { blocking: 0, warnings: [] });
    const link = "https://github.com/o/r/actions/runs/777/job/1";
    let reran = false;
    const w = await finalized({ required: ["CI"], ciFn: (a) => {
      if (a[1] === "rerun") { reran = true; return { code: 0, stdout: "", stderr: "" }; }
      return { code: 0, stdout: JSON.stringify([{ name: "CI", bucket: reran ? "pending" : "cancel", link }]), stderr: "" };
    } });
    w.io.sleep = async () => {};
    assert.equal(await reviewStagingFromCli(["--summary", "--json"], w.io), 1);
    assert.match(posted(w)[0], /FORGE:GATE_FAILURE/);
    const d = JSON.parse(w.out.at(-1));
    assert.equal(d.ciFailing, 1);
    assert.equal(d.ciCancelOnly, false);
    assert.equal(d.ciPendingOnly, true);
    const mixed = await finalized({ required: ["CI", "lint"], ciFn: () => ({ code: 0, stdout: JSON.stringify([{ name: "CI", bucket: "pending" }, { name: "lint", bucket: "fail" }]), stderr: "" }) });
    await reviewStagingFromCli(["--summary", "--json"], mixed.io);
    const dm = JSON.parse(mixed.out.at(-1));
    assert.equal(dm.ciFailing, 2);
    assert.equal(dm.ciPendingOnly, false);
  });

  it("forge.yaml gate.required_checks adds required checks", () => {
    const ck = [{ name: "CI", bucket: "pass" }, { name: "lighthouse-hands", bucket: "fail" }];
    assert.deepEqual(classifyChecks(ck, ["CI"]), { blocking: 0, warnings: ["lighthouse-hands"] });
    assert.deepEqual(classifyChecks(ck, ["CI", "lighthouse-hands"]), { blocking: 1, warnings: [] });
    assert.deepEqual(classifyChecks(ck, []), { blocking: 1, warnings: [] });
  });

  it("a LIKELY HIGH does not block; a deleted test-gate verdict fails closed", async () => {
    const w = await finalized({ findings: [{ severity: "HIGH", confidence: "LIKELY" }] });
    assert.equal(await reviewStagingFromCli(["--summary"], w.io), 0, w.err.join("\n"));
    const w2 = await finalized();
    delete w2.files[`${SD}/42_test_gate_verdict`];
    assert.equal(await reviewStagingFromCli(["--summary"], w2.io), 1);
    assert.match(posted(w2)[0], /test-gate result missing\/invalid/);
  });

  it("refuses without --finalize state or when the head moved; posts no marker", async () => {
    const w = postWorld();
    assert.equal(await reviewStagingFromCli(["--summary"], w.io), 1);
    assert.match(w.err.join("\n"), /run forgedock review-staging 42 --finalize first/);
    const w2 = await finalized();
    w2.io.gh = ((orig) => async (a) => (a[1] === "view" && !a.includes("headRefName") ? `${"f".repeat(40)}\n` : orig(a)))(w2.io.gh);
    assert.equal(await reviewStagingFromCli(["--summary"], w2.io), 1);
    assert.match(w2.err.join("\n"), /head moved since --finalize/);
    assert.equal(posted(w).length + posted(w2).length, 0);
  });

  it("a failed post of the summary is BLOCKED", async () => {
    const w = await finalized();
    w.io.gh = ((orig) => async (a) => { if (a[1] === "comment") throw new Error("HTTP 502"); return orig(a); })(w.io.gh);
    assert.equal(await reviewStagingFromCli(["--summary"], w.io), 1);
    assert.match(w.err.join("\n"), /could not post the Phase 8 summary/);
  });

  it("stagingVerdict precedence: CI, invalid test gate, CRITICAL, HIGH", () => {
    const base = { ciFailing: 0, testGateInvalid: false, confirmedCritical: 0, confirmedHigh: 0 };
    assert.equal(stagingVerdict(base).verdict, "APPROVE FOR DEPLOY");
    assert.equal(stagingVerdict({ ...base, confirmedHigh: 1, ciFailing: 1 }).verdict, "BLOCK DEPLOY");
    assert.equal(stagingVerdict({ ...base, testGateInvalid: true }).verdict, "BLOCK DEPLOY");
    assert.equal(stagingVerdict({ ...base, confirmedHigh: 2 }).verdict, "NEEDS FIXES FIRST");
  });

  it("stagingVerdict honours release.block_severity (#6174): medium blocks, critical lets HIGH through", () => {
    const base = { ciFailing: 0, testGateInvalid: false, confirmedCritical: 0, confirmedHigh: 0, confirmedMedium: 0 };
    assert.equal(stagingVerdict({ ...base, confirmedMedium: 1 }).verdict, "APPROVE FOR DEPLOY");
    assert.equal(stagingVerdict({ ...base, confirmedMedium: 1, blockSeverity: "MEDIUM" }).verdict, "NEEDS FIXES FIRST");
    assert.equal(stagingVerdict({ ...base, confirmedHigh: 1, blockSeverity: "CRITICAL" }).verdict, "APPROVE FOR DEPLOY");
    assert.equal(stagingVerdict({ ...base, confirmedCritical: 1, blockSeverity: "CRITICAL" }).verdict, "BLOCK DEPLOY");
  });
});

describe("review-staging --delta (#4360)", () => {
  const DELTA_CTX = ctxJson({
    roster: { tier: "medium", reason: "delta fedcba9..0123456: domains the delta touches", agents: ["security"] },
    delta: { mode: "DELTA", from: FROM, carried_from: "", full_rounds: 0, files: ["a.js"] },
    slices: { security: { paths: ["a.js"], diff_file: "/slice-security.diff" } },
  });

  it("parses a full SHA", () => {
    assert.equal(parseArgs(["42", "--delta", FROM]).delta, FROM);
  });

  it("passes --delta-from with the unchanged --no-delta, briefs the delta only, and credits the spec panel; markers unchanged", async () => {
    const w = world({ prepare: { code: 0, ctx: DELTA_CTX } });
    assert.equal(await reviewStagingFromCli(["42", "--delta", FROM], w.io), 0, w.err.join("\n"));
    const prep = w.scripts.find((s) => s.script === "review-prepare.sh").args;
    assert.equal(flagOf(prep, "--delta-from"), FROM);
    for (const f of ["--no-delta", "--build-gate", "advisory"]) assert.ok(prep.includes(f), f);
    assert.deepEqual(comments(w), [`<!-- FORGE:REVIEW_ROUTE mode=staging-deploy spec=review-pr-staging.md sha=${HEAD.slice(0, 7)} -->`]);
    const sec = w.files[`${SD}/review-staging-42/brief-security.md`];
    assert.ok(sec.includes(`DELTA review: review only the changes in ${FROM}..${HEAD}`) && sec.includes("DELTA_FILES: a.js"));
    assert.ok(!sec.includes("SCOPE_MODE=scoped"), "the delta replaces the bundle scope text");
    assert.ok(sec.includes("<!-- FORGE:REVIEW-AGENT:security -->") && sec.includes(`Reviewed-SHA: ${HEAD}`));
    const out = w.out[0];
    assert.match(out, new RegExp(`^DELTA: ${FROM}\\.\\.${HEAD} files=1$`, "m"));
    assert.deepEqual(out.split("\n").filter((l) => l.startsWith("DISPATCH ")), [`DISPATCH security ${SD}/review-staging-42/brief-security.md`]);
    assert.match(out, /spec-owned panel .* is credited from the earlier pass at fedcba9; dispatch only the DISPATCH lines/);
    assert.ok(!out.includes("dispatch the spec-owned panel per"));
  });

  it("--json carries the delta; a FULL context (empty delta fell back) reports none", async () => {
    const w = world({ prepare: { code: 0, ctx: DELTA_CTX } });
    assert.equal(await reviewStagingFromCli(["42", "--delta", FROM, "--json"], w.io), 0);
    assert.deepEqual(JSON.parse(w.out[0]).delta, { from: FROM, files: ["a.js"] });
    const w2 = world();
    assert.equal(await reviewStagingFromCli(["42", "--delta", FROM], w2.io), 0);
    assert.ok(!w2.out[0].includes("DELTA:") && w2.out[0].includes("dispatch the spec-owned panel per"));
  });

  it("a --delta equal to the head is a stop: no marker, no scripts", async () => {
    const w = world();
    assert.equal(await reviewStagingFromCli(["42", "--delta", HEAD], w.io), 1);
    assert.equal(comments(w).length + w.scripts.length, 0);
    assert.match(w.err.join("\n"), /nothing to review/);
  });

  it("a BLOCKED delta prepare (no earlier pass to credit) stops with its blocker", async () => {
    const w = world({ prepare: { code: 3, ctx: { status: "BLOCKED", blockers: ["--delta-from x: no earlier pass to credit"] } } });
    assert.equal(await reviewStagingFromCli(["42", "--delta", FROM], w.io), 1);
    assert.match(w.err.join("\n"), /no earlier pass to credit/);
  });

  it("--finalize adds the delta files to the scope set and records the delta; --summary names the credited pass", async () => {
    const w = postWorld({ files: { [CTX]: JSON.stringify(DELTA_CTX) }, scope: { scope_mode: "scoped", cross_pr_files: ["b.js"], unreviewed_files: [], deploy_wiring_files: [] } });
    assert.equal(await reviewStagingFromCli(FIN, w.io), 0, w.err.join("\n"));
    assert.equal(w.files[`${SD}/42_scope-files.txt`], "a.js\nb.js\n");
    assert.equal(flagOf(rfCalls(w)[0].args, "--context"), CTX, "extract reads the DELTA context (it credits the earlier pass)");
    assert.deepEqual(JSON.parse(w.files[`${SD}/42_finalize.json`]).delta, { from: FROM, files: ["a.js"] });
    assert.match(w.out[0], new RegExp(`^DELTA_FROM=${FROM}$`, "m"));
    w.gh.length = 0; w.out.length = 0;
    assert.equal(await reviewStagingFromCli(["--summary"], w.io), 0, w.err.join("\n"));
    const b = comments(w)[0];
    assert.ok(b.includes(`- delta pass: fedcba9..${HEAD.slice(0, 7)} (1 file(s)); earlier pass at ${FROM} credited`));
    assert.ok(b.startsWith("<!-- FORGE:GATE_PASS -->\n") && b.includes("<!-- FORGE:GATE_PASS:TYPE=staging-review|BUNDLE=5 6 -->"));
  });

  it("a FULL review records no delta", async () => {
    const w = postWorld();
    assert.equal(await reviewStagingFromCli(FIN, w.io), 0);
    assert.equal(JSON.parse(w.files[`${SD}/42_finalize.json`]).delta, null);
    assert.ok(!w.out[0].includes("DELTA_FROM="));
  });
});

describe("CI exclusion list drift (#4952)", () => {
  it("commands/deploy-pr.md excludes exactly the checks CI_EXCLUDED_CHECKS does", () => {
    const md = readFileSync(`${REPO_ROOT}/commands/deploy-pr.md`, "utf8");
    // each `select(.name != "a" and .name != "b" ...)` jq filter in the spec is one copy of the list
    const filters = [...md.matchAll(/select\((\.name != "[^"]+"(?: and \.name != "[^"]+")*)\)/g)].map((m) => [...m[1].matchAll(/\.name != "([^"]+)"/g)].map((x) => x[1]));
    assert.ok(filters.length >= 2, "the spec's jq exclusion filters were found");
    for (const names of filters) assert.deepEqual([...names].sort(), [...CI_EXCLUDED_CHECKS].sort());
  });
});

describe("review-staging --post-reviewer and delivery repair (#5317)", () => {
  const MAN = JSON.stringify({ pr: 42, head: HEAD, agents: [{ domain: "security", brief: `${SD}/review-staging-42/brief-security.md` }] });
  const pw = (o = {}) => postWorld({ files: { [`${SD}/42_review_manifest.json`]: MAN, [`${SD}/42_launched_review_agents`]: "security\nregression-risk\n", "/body.md": o.body ?? "<!-- FORGE:REVIEW-AGENT:secuirty -->\nReviewed-SHA: 0123456\n\nbody\n<!-- REVIEW-FINDINGS-START -->\n<!-- REVIEW-FINDINGS-END -->" } });
  it("writes the marker and full SHA from the manifest, replacing a typed header", async () => {
    const w = pw();
    assert.equal(await reviewStagingFromCli(["42", "--post-reviewer", "security", "--body-file", "/body.md"], w.io), 0, w.err.join("\n"));
    const body = comments(w)[0];
    assert.ok(body.startsWith(`<!-- FORGE:REVIEW-AGENT:security -->\nReviewed-SHA: ${HEAD}\n\nbody`), body);
    assert.ok(!body.includes("secuirty") && !body.includes("0123456\n"));
  });
  it("refuses to post when the manifest head is not the PR head (stale Reviewed-SHA)", async () => {
    const stale = JSON.stringify({ pr: 42, head: "b".repeat(40), agents: [{ domain: "security", brief: "x" }] });
    const w = postWorld({ files: { [`${SD}/42_review_manifest.json`]: stale, [`${SD}/42_launched_review_agents`]: "security\n", "/body.md": "body" } });
    assert.equal(await reviewStagingFromCli(["42", "--post-reviewer", "security", "--body-file", "/body.md"], w.io), 1);
    assert.equal(comments(w).length, 0);
    assert.match(w.err.join("\n"), /stale Reviewed-SHA/);
  });
  it("accepts a launched spec-panel domain and refuses an unlaunched name", async () => {
    const w = pw();
    assert.equal(await reviewStagingFromCli(["42", "--post-reviewer", "regression-risk", "--body-file", "/body.md"], w.io), 0);
    const w2 = pw();
    assert.equal(await reviewStagingFromCli(["42", "--post-reviewer", "secuirty", "--body-file", "/body.md"], w2.io), 1);
    assert.equal(comments(w2).length, 0);
    assert.match(w2.err.join("\n"), /not a launched reviewer[\s\S]*security/);
  });
  it("finalize relays a single REDISPATCH: only the stale reviewer is re-run", async () => {
    const stdout = "DELIVERY: infra: stale or wrong Reviewed-SHA 0123456 (expected X)\nREDISPATCH infra /sd/review-staging-42/brief-infra.md";
    const w = postWorld({ delivery: { code: 1, stdout, stderr: "" } });
    assert.equal(await reviewStagingFromCli(FIN, w.io), 1);
    const err = w.err.join("\n");
    assert.match(err, /stale or wrong Reviewed-SHA/);
    assert.match(err, /re-run only infra \(/);
  });
  it("rejects bad --post-reviewer usage", () => {
    assert.throws(() => parseArgs(["--post-reviewer", "Bad Name", "--body-file", "f"]));
    assert.throws(() => parseArgs(["--post-reviewer", "security"]));
    assert.throws(() => parseArgs(["--body-file", "f"]));
  });
});

describe("readConfig release.block_severity (#6174)", () => {
  const cfgIo = (rel) => ({ env: {}, cwd: "/w", readFile: () => `project:\n  owner: o\n  repo: r\n${rel}` });
  it("parses block_severity, defaults and normalises unknown to HIGH", () => {
    assert.equal(readConfig(cfgIo("release:\n  block_severity: medium\n")).blockSeverity, "MEDIUM");
    assert.equal(readConfig(cfgIo("release:\n  block_severity: critical\n")).blockSeverity, "CRITICAL");
    assert.equal(readConfig(cfgIo("")).blockSeverity, "HIGH");
    assert.equal(readConfig(cfgIo("release:\n  block_severity: bogus\n")).blockSeverity, "HIGH");
  });
});

describe("readConfig gate.required_checks (#5504)", () => {
  const cfgIo = (gate) => ({ env: {}, cwd: "/w", readFile: () => `project:\n  owner: o\n  repo: r\ngate:\n${gate}` });
  it("readConfig parses gate.required_checks in block and flow style", () => {
    assert.deepEqual(readConfig(cfgIo('  required_checks:\n    - "CI"\n    - "lint"\n')).extraRequiredChecks, ["CI", "lint"]);
    assert.deepEqual(readConfig(cfgIo('  required_checks: ["CI", "lint"]\n')).extraRequiredChecks, ["CI", "lint"]);
  });
  it("a red check outside gate.required_checks is a warning, not a block", () => {
    const extra = readConfig(cfgIo('  required_checks: ["CI"]\n')).extraRequiredChecks;
    const ck = [{ name: "CI", bucket: "pass" }, { name: "macos", bucket: "fail" }];
    assert.deepEqual(classifyChecks(ck, requiredSet({ checks: [] }, extra)), { blocking: 0, warnings: ["macos"] });
  });
});

describe("pre-dispatch refuses until CI is green (#6164)", () => {
  const ck = (rows) => JSON.stringify(rows.map(([name, bucket]) => ({ name, bucket, link: "" })));
  const blockerOf = (w) => w.err.concat(w.out).join("\n");
  it("ciState lists pending (incl. required-but-unreported) and failing required checks; excluded checks never count", () => {
    const st = ciState([{ name: "build", bucket: "pending" }, { name: "lint", bucket: "fail" }, { name: "forge/deploy-gate", bucket: "fail" }], ["build", "lint", "e2e"]);
    assert.deepEqual(st, { pending: ["build", "e2e"], failing: ["lint"], green: false });
    assert.equal(ciState([{ name: "build", bucket: "pass" }], ["build"]).green, true);
    assert.equal(ciState([{ name: "build", bucket: "pass" }, { name: "build", bucket: "cancel" }], []).green, true, "a pass beats a cancelled duplicate (#5502)");
  });
  it("a pending required check refuses after the open-finding gate, naming the sha", async () => {
    const w = world({ ci: ck([["build", "pending"], ["lint", "fail"]]), required: ["build", "lint"] });
    assert.equal(await reviewStagingFromCli(["42"], w.io), 1);
    assert.match(blockerOf(w), new RegExp(`REVIEW_RESULT: status: BLOCKED, blocker: CI not green on ${HEAD.slice(0, 7)} \\(pending: build, failing: lint\\); review starts after CI is green`));
    assert.deepEqual(w.scripts.map((x) => x.sub), ["bundle", "gate"], "the open-finding gate runs first; no scope, prepare or briefs after the CI refusal");
  });
  it("applies to --delta too", async () => {
    const w = world({ ci: ck([["build", "fail"]]), required: ["build"] });
    assert.equal(await reviewStagingFromCli(["42", "--delta", "f".repeat(40)], w.io), 1);
    assert.match(blockerOf(w), /CI not green on/);
  });
  it("an open-finding block wins over CI: the gate runs first and CI is never read", async () => {
    const w = world({ gate: { code: 1, stdout: "RESULT: BLOCK DEPLOY", stderr: "" }, ci: ck([["build", "pending"]]), required: ["build"] });
    assert.equal(await reviewStagingFromCli(["42"], w.io), 1);
    assert.ok(!w.gh.some((a) => a[0] === "pr" && a[1] === "checks"));
  });
  it("--gate-only runs bundle and gate only (no route marker, no CI read, no briefs)", async () => {
    const w = world();
    assert.equal(await reviewStagingFromCli(["42", "--gate-only"], w.io), 0, w.err.join("\n"));
    assert.deepEqual(w.scripts.map((x) => x.sub), ["bundle", "gate"]);
    assert.deepEqual(comments(w), []);
    assert.match(w.out.join("\n"), /OPEN_FINDING_GATE: PASS on PR #42/);
  });
  it("green CI proceeds; --allow-ci-pending overrides and is recorded in the route marker", async () => {
    const ok = world({ ci: ck([["build", "pass"]]), required: ["build"] });
    assert.equal(await reviewStagingFromCli(["42"], ok.io), 0, ok.err.join("\n"));
    assert.ok(!comments(ok)[0].includes("allow_ci_pending"));
    const w = world({ ci: ck([["build", "pending"]]), required: ["build"] });
    assert.equal(await reviewStagingFromCli(["42", "--allow-ci-pending"], w.io), 0, w.err.join("\n"));
    assert.match(comments(w)[0], /sha=0123456 allow_ci_pending=true -->$/);
  });
  it("an unreadable CI read fails closed; --allow-ci-pending belongs to the pre-dispatch", async () => {
    const w = world({ ciCode: 1, ci: "" });
    assert.equal(await reviewStagingFromCli(["42"], w.io), 1);
    assert.equal(await reviewStagingFromCli(["42", "--summary", "--allow-ci-pending"], world().io), 2);
  });
});

describe("scopeSection bound (#6604)", () => {
  const scope = (n) => ({ scope_mode: "scoped", reviewed_pr_count: n, reviewed_commits: Array.from({ length: n * 3 }, (_, i) => `r${i}`.padEnd(40, "0")), unreviewed_commits: ["u1", "u2"], cross_pr_files: ["a.js"], deploy_wiring_files: [] });
  it("prompt size is independent of the reviewed bundle size (10 vs 200 PRs)", () => {
    const a = scopeSection(scope(10), null, "h"), b = scopeSection(scope(200), null, "h");
    assert.ok(Math.abs(a.length - b.length) < 30, `${a.length} vs ${b.length}`);
    assert.ok(b.includes("UNREVIEWED_COMMITS: u1 u2") && !b.includes("r599"), "only the unreviewed set is listed");
  });
  it("a huge unreviewed set is capped", () => {
    const s = scopeSection({ ...scope(1), unreviewed_commits: Array.from({ length: 500 }, (_, i) => `u${i}`) }, null, "h");
    assert.ok(s.includes("+300 more") && !s.includes("u499"));
  });
});

describe("review-staging bundle range is the PR head, not the lane branch", () => {
  const stagingArg = (w, sub) => { const s = w.scripts.find((x) => x.script === "review-staging-pre.sh" && x.sub === sub); return s && s.args[s.args.indexOf("--staging") + 1]; };
  it("a snapshot release PR bundles and scopes main..release/<id>, and records it for the later fences", async () => {
    const w = world({ headRef: "release/2026-12-13b" });
    assert.equal(await reviewStagingFromCli(["42"], w.io), 0, w.err.join("\n"));
    assert.equal(stagingArg(w, "bundle"), "release/2026-12-13b");
    assert.equal(stagingArg(w, "scope"), "release/2026-12-13b");
    assert.equal(w.files[`${SD}/42_bundle-branch.txt`], "release/2026-12-13b\n");
  });
  it("a staging-head PR keeps main..staging", async () => {
    const w = world({ headRef: "staging" });
    assert.equal(await reviewStagingFromCli(["42"], w.io), 0, w.err.join("\n"));
    assert.equal(stagingArg(w, "bundle"), "staging");
  });
  it("the --gate-only check uses the PR head too", async () => {
    const w = world({ headRef: "release/20261214-1" });
    assert.equal(await reviewStagingFromCli(["42", "--gate-only"], w.io), 0, w.err.join("\n"));
    assert.equal(stagingArg(w, "bundle"), "release/20261214-1");
  });
  for (const [name, o, re] of [
    ["an unreadable head", { headRefErr: "HTTP 502" }, /head branch unreadable/],
    ["a fork head", { headRef: "staging", cross: true }, /not a branch of o\/r/],
    ["an option-like head", { headRef: "-x" }, /not a valid branch name/],
  ]) {
    it(`${name} blocks before any script runs (fail closed, no lane-branch fallback)`, async () => {
      const w = world(o);
      assert.equal(await reviewStagingFromCli(["42"], w.io), 1);
      assert.match(w.err.concat(w.out).join("\n"), re);
      assert.equal(w.scripts.filter((x) => x.script === "review-staging-pre.sh").length, 0);
    });
  }
});

describe("settleStuckChecks (#6914)", () => {
  const link = "https://github.com/o/r/actions/runs/9/job/77";
  const stuck = [{ name: "Shell portability lint", bucket: "pending", link }, { name: "other", bucket: "pass", link: "" }];
  it("counts a pending check as pass when its run completed and the job succeeded", async () => {
    const out = await settleStuckChecks(stuck, async () => ({ status: "completed", jobs: [{ id: 77, name: "Shell portability lint", conclusion: "success" }] }));
    assert.equal(out[0].bucket, "pass");
  });
  it("stays pending while the run is in progress, the job failed, or the run is unreadable", async () => {
    for (const run of [{ status: "in_progress", jobs: [{ id: 77, name: "x", conclusion: "success" }] }, { status: "completed", jobs: [{ id: 77, name: "x", conclusion: "failure" }] }, null]) {
      assert.equal((await settleStuckChecks(stuck, async () => run))[0].bucket, "pending");
    }
  });
});

describe("ciNotGreen settles a stuck check-run (#6914)", () => {
  const link = "https://github.com/o/r/actions/runs/9/job/77";
  const mk = (runStatus, conclusion) => ({
    cwd: ".",
    gh: async () => { throw new Error("404 not found"); },
    run: async (_c, args) => {
      const a = args.join(" ");
      if (a.startsWith("pr checks")) return { code: 8, stdout: JSON.stringify([{ name: "Lint", bucket: "pending", link }]), stderr: "" };
      if (a.includes("/jobs")) return { code: 0, stdout: JSON.stringify({ jobs: [{ id: 77, name: "Lint", conclusion }] }), stderr: "" };
      return { code: 0, stdout: JSON.stringify({ status: runStatus }), stderr: "" };
    },
  });
  const cfg = { ghRepo: "o/r", defaultBranch: "main", extraRequiredChecks: [] };
  it("is green when the run completed and the job succeeded", async () => {
    assert.equal(await ciNotGreen(mk("completed", "success"), cfg, 1, {}), null);
  });
  it("stays blocked while the run is in progress", async () => {
    assert.deepEqual((await ciNotGreen(mk("in_progress", "success"), cfg, 1, {})).pending, ["Lint"]);
  });
});
