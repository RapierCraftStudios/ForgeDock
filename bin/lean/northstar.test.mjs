// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "../tests/_tmp.mjs";
import { parseNorthstarConfig, readNorthstar, parseNorthstarVerdict, deterministicPlacement, northstarAdmission, formatNorthstarLine, NORTHSTAR_LABEL, NORTHSTAR_MARKER } from "./northstar.mjs";
import { prefilterIssue } from "./prefilter.mjs";
import { formatOutcomeLists } from "./orchestrate.mjs";
import { classifyNeedsHuman, OUTCOME_CODES } from "../engine/outcome-codes.mjs";
import { northstarSummary, buildScorecard, renderScorecard, parseRegisterComments } from "../stats/scorecard.mjs";

const NS = "# North Star\n\n## Non-negotiables\n1. Deterministic first. Facts come from scripts.\n2. No operator-specific features.\n";
const fence = (o) => "```json\n" + JSON.stringify(o) + "\n```";
// one fixture issue per verdict, with the reply the small model gives for it
const FIXTURES = {
  10: { issue: { title: "Cache the graph", body: "Cache the dependency graph." }, reply: { verdict: "aligned", clause: "", summary: "serves cost" } },
  11: { issue: { title: "Rescope the retry loop", body: "Add retries and an agent that votes." }, reply: { verdict: "amend", clause: "Deterministic first", summary: "drop the agent", rescope: "Add retries only, decided by a script." } },
  12: { issue: { title: "Add my-desk shortcut", body: "A flag for my personal desk setup." }, reply: { verdict: "off-direction", clause: "No operator-specific features", summary: "personal setup" } },
  13: { issue: { title: "Let the LLM own state", body: "State should live in the model memory." }, reply: { verdict: "challenges-northstar", clause: "Deterministic first. Facts come from scripts.", summary: "argues for model-owned state", proposal: "1. Model-first. State may live in the model." } },
};

function world(over = {}) {
  const w = { comments: [], labels: [], creates: [], puts: [], prs: [], runner: [], issues: {} };
  for (const [n, f] of Object.entries(FIXTURES)) w.issues[n] = { number: Number(n), state: "OPEN", labels: [], comments: [], ...f.issue, ...(over[n] ?? {}) };
  w.io = {
    gh: async (a) => {
      const k = a.slice(0, 2).join(" ");
      if (k === "issue view") return JSON.stringify(w.issues[Number(a[2])]);
      if (k === "issue comment") { w.comments.push([Number(a[2]), a[a.indexOf("--body") + 1]]); return ""; }
      if (k === "issue edit") { w.labels.push([Number(a[2]), a[a.indexOf("--add-label") + 1]]); return ""; }
      if (k === "repo view") return "main\n";
      if (k === "search prs") return "[]";
      if (a[0] === "api" && a.includes("POST")) { w.creates.push(a.find((x) => x.startsWith("ref="))); return ""; }
      if (a[0] === "api" && a.includes("PUT")) { w.puts.push(a.find((x) => x.startsWith("branch="))); return ""; }
      if (a[0] === "api") return "abc123\n";
      if (k === "pr create") { w.prs.push(a[a.indexOf("--base") + 1] + "<-" + a[a.indexOf("--head") + 1]); return "https://github.com/o/r/pull/9\n"; }
      throw new Error(`unexpected gh ${a.join(" ")}`);
    },
    git: async () => { throw new Error("no git"); },
    runner: async (o) => { w.runner.push(o.role); const n = Number(/Issue #(\d+)/.exec(o.prompt)[1]); return { text: fence(FIXTURES[n].reply), costUsd: 0.01 }; },
  };
  return w;
}
const ns = (gate) => ({ cfg: { gate, path: "NORTHSTAR.md" }, text: NS, path: "NORTHSTAR.md" });
const run = (w, n, gate, extra = {}) => prefilterIssue({ issue: n, repo: "o/r", lane: "staging", cwd: "/nonexistent", io: w.io, northstar: ns(gate), ...extra });

describe("north star config and source", () => {
  it("defaults to shadow, reads the repo's own file or the forge.yaml path, and has no gate without one", () => {
    assert.equal(parseNorthstarConfig(null).gate, "shadow");
    assert.equal(parseNorthstarConfig({ gate: "ENFORCE", path: "docs/NS.md" }).gate, "enforce");
    assert.equal(parseNorthstarConfig({ gate: "bogus" }).gate, "shadow");
    const d = tmpDir("ns-");
    assert.equal(readNorthstar(d, null), null); // no North Star: no gate
    writeFileSync(join(d, "NORTHSTAR.md"), NS);
    assert.equal(readNorthstar(d, null).text, NS);
    assert.equal(readNorthstar(d, { gate: "off" }), null);
    writeFileSync(join(d, "ALT.md"), "alt star");
    assert.equal(readNorthstar(d, { path: "ALT.md" }).text, "alt star");
    assert.equal(readNorthstar(d, { path: "../ALT.md" }), null);
    assert.equal(readNorthstar(d, { path: "/etc/passwd" }), null);
  });
  it("parses verdicts, drops a non-aligned verdict without a clause, and applies only a unique edit", () => {
    assert.equal(parseNorthstarVerdict(fence({ verdict: "off-direction", summary: "x" })), null);
    assert.equal(parseNorthstarVerdict(fence({ verdict: "aligned" })).verdict, "aligned");
    assert.equal(parseNorthstarVerdict("nope"), null);
  });
});

describe("north star gate: every verdict, shadow vs enforce", () => {
  it("shadow logs every verdict and never holds, labels or opens a PR", async () => {
    const w = world(), events = [];
    for (const n of [10, 11, 12, 13]) {
      const r = await run(w, n, "shadow", { emit: async (t, d, c) => events.push([t, d.verdict, c.issue]) });
      assert.equal(r.parked, undefined, `#${n} not held`);
      assert.equal(r.northstar.held, false);
      assert.equal(r.northstar.verdict, FIXTURES[n].reply.verdict);
    }
    assert.deepEqual(events.map((e) => e[1]), ["aligned", "amend", "off-direction", "challenges-northstar"]);
    assert.ok(events.every((e) => e[0] === "northstar.verdict"));
    assert.equal(w.labels.length, 0); assert.equal(w.prs.length, 0); assert.equal(w.puts.length, 0);
    assert.equal(w.comments.length, 4, "a FORGE:DECISION-style note for each");
    assert.ok(w.comments.every(([, b]) => b.includes(`<!-- ${NORTHSTAR_MARKER} -->`) && b.includes("FORGE:DECISION")));
  });
  it("enforce: aligned proceeds silently, amend posts the rescope and proceeds", async () => {
    const w = world();
    const a = await run(w, 10, "enforce");
    assert.equal(a.parked, undefined); assert.equal(w.comments.length, 0);
    const m = await run(w, 11, "enforce");
    assert.equal(m.parked, undefined); assert.equal(m.northstar.held, false);
    assert.match(w.comments[0][1], /Proposed rescope/); assert.match(w.comments[0][1], /retries only/);
    assert.equal(w.labels.length, 0);
  });
  it("enforce: off-direction is labelled northstar:review, held and never reaches the lane", async () => {
    const w = world();
    const r = await run(w, 12, "enforce");
    assert.equal(r.parked, true); assert.equal(r.kind, "northstar-review");
    assert.deepEqual(w.labels, [[12, NORTHSTAR_LABEL]]);
    assert.match(w.comments[0][1], /No operator-specific features/);
    assert.equal(w.prs.length, 0);
  });
  it("enforce: challenges-northstar is held with the proposed wording, and no PR or default-branch write is made", async () => {
    const w = world();
    const r = await run(w, 13, "enforce");
    assert.equal(r.parked, true); assert.equal(r.kind, "northstar-review");
    assert.match(r.detail, /proposed wording: 1\. Model-first/);
    assert.equal(w.prs.length, 0); assert.equal(w.puts.length, 0); assert.equal(w.creates.length, 0);
    assert.match(w.comments[0][1], /Proposed North Star wording/);
    assert.deepEqual(w.labels, [[13, NORTHSTAR_LABEL]]);
  });
  it("a recorded verdict is reused (no second model call), an owner-approved issue proceeds, a held label stays held", async () => {
    const w = world();
    await run(w, 12, "shadow");
    const rec = w.comments[0][1];
    w.issues[12].comments = [{ body: rec, author: { login: "rapiercraft-forgedock" }, authorAssociation: "CONTRIBUTOR" }];
    w.runner.length = 0;
    const r = await run(w, 12, "enforce"); // judged in shadow, enforce now
    assert.equal(w.runner.length, 0); assert.equal(r.parked, true);
    w.issues[12].labels = [{ name: "northstar:approved" }];
    assert.equal((await run(w, 12, "enforce")).parked, undefined);
    w.issues[12].labels = [{ name: NORTHSTAR_LABEL }];
    w.issues[12].comments = [];
    assert.equal((await run(w, 12, "enforce")).parked, true);
    assert.equal(w.runner.length, 0);
  });
  it("fails open: no North Star, an unparseable reply and a runner error all proceed", async () => {
    const w = world();
    assert.equal((await prefilterIssue({ issue: 12, repo: "o/r", lane: "staging", cwd: "/x", io: w.io, northstar: null })).parked, undefined);
    assert.equal(w.runner.length, 0);
    w.io.runner = async () => ({ text: "garbage" });
    assert.equal((await run(w, 12, "enforce")).parked, undefined);
    w.io.runner = async () => { throw new Error("boom"); };
    assert.equal((await run(w, 12, "enforce")).parked, undefined);
    assert.equal(await northstarAdmission({ iss: w.issues[12], repo: "o/r", io: w.io, northstar: ns("shadow"), dryRun: true }), null);
  });
});

describe("north star: deterministic first", () => {
  const cases = [
    ["host-task label", { labels: [{ name: "host-task" }] }],
    ["external-prerequisite label", { labels: [{ name: "external-prerequisite" }] }],
    ["engine-filed marker", { body: "<!-- FORGE:ENVSIG x --> off-direction text" }],
    ["epic label", { labels: [{ name: "epic" }] }],
    ["cites NORTHSTAR clause numbers", { body: "Serves NORTHSTAR non-negotiable 2 (cut waste)." }],
  ];
  for (const [name, over] of cases) {
    it(`${name}: placed without a model call, even when it reads off-direction`, async () => {
      const w = world({ 12: over });
      const r = await run(w, 12, "enforce");
      assert.equal(w.runner.length, 0);
      assert.equal(r.parked, undefined); assert.equal(r.northstar.source, "deterministic"); assert.equal(r.northstar.verdict, "aligned");
    });
  }
  it("an unplaceable issue is judged by the model, and an already-fixed one is closed before the gate", async () => {
    assert.equal(deterministicPlacement({ title: "x", body: "plain" }), null);
    const w = world();
    await run(w, 12, "shadow");
    assert.deepEqual(w.runner, ["northstar"]);
    const w2 = world();
    w2.io.runner = async (o) => { w2.runner.push(o.role); return { text: fence({ verdict: "ALREADY-FIXED", summary: "done", evidence: ["a.js:1"] }) }; };
    w2.io.gh = ((g) => async (a) => (a.slice(0, 2).join(" ") === "search prs" ? JSON.stringify([{ number: 5, title: "Fixes #12", body: "", url: "u" }]) : a.slice(0, 2).join(" ") === "issue close" ? "" : g(a)))(w2.io.gh);
    const r = await run(w2, 12, "enforce");
    assert.equal(r.closed, true); assert.deepEqual(w2.runner, ["prefilter"]);
  });
});

describe("north star in the batch: escalation and scorecard", () => {
  it("a held row is a human escalation and the verdict counts are one report line", () => {
    assert.equal(classifyNeedsHuman({ outcome: "needs-human", code: OUTCOME_CODES.NORTHSTAR_REVIEW }), "human");
    const rows = [
      { issue: 12, outcome: "needs-human", code: "northstar.review", detail: "North Star (off-direction)", prefilter: { northstar: { verdict: "off-direction", gate: "enforce", held: true } } },
      { issue: 10, outcome: "merged", prefilter: { northstar: { verdict: "aligned", gate: "enforce", held: false } } },
    ];
    const lists = formatOutcomeLists(rows).join("\n");
    assert.match(lists, /escalations[\s\S]*#12 \(northstar\.review\)/);
    const ch = formatOutcomeLists([{ issue: 13, outcome: "needs-human", code: "northstar.review", detail: "North Star (challenges-northstar): x", prefilter: { northstar: { verdict: "challenges-northstar", gate: "enforce", held: true, proposal: "1. Model-first." } } }]).join("\n");
    assert.match(ch, /#13 \(northstar\.review\).*proposed North Star wording: 1\. Model-first\./);
    assert.match(formatNorthstarLine(rows), /north star \(enforce\): 1 aligned, 0 amend, 1 off-direction, 0 challenges-northstar; 1 held/);
    assert.equal(formatNorthstarLine([{ issue: 1 }]), "");
  });
  it("the scorecard carries verdict counts and the false-hold rate", () => {
    const body = (e) => `<!-- ${NORTHSTAR_MARKER} -->\n<!-- FORGE:DECISION -->\n## x\n${fence(e)}`;
    const reg = parseRegisterComments([10, 12, 13].map((i, k) => ({ body: body({ issue: i, verdict: ["aligned", "off-direction", "challenges-northstar"][k], held: k > 0 }), author_association: "OWNER", user: { login: "o", type: "User" } })));
    assert.equal(reg.northstar.length, 3);
    const sc = buildScorecard({ release: "v1", records: [{ version: "v1", finished: true, reason: "merged", issue: 12 }], northstar: reg.northstar });
    assert.equal(sc.northstar.counts["off-direction"], 1);
    assert.equal(sc.northstar.held, 2); assert.equal(sc.northstar.falseHoldRate, 0.5);
    assert.match(renderScorecard(sc), /North Star gate: 3 judged/);
    assert.equal(buildScorecard({ release: "v1" }).northstar, null);
    assert.match(sc.northstar.exit, /^insufficient \(2\/20\)/);
    // exit criterion: >= 20 hold-class verdicts and a false-hold rate of at most 10%
    const many = (n) => Array.from({ length: n }, (_, i) => ({ issue: 100 + i, verdict: "off-direction", held: false }));
    const rec = (k) => Array.from({ length: k }, (_, i) => ({ version: "v1", finished: true, reason: "merged", issue: 100 + i }));
    assert.equal(northstarSummary(many(20), rec(2)).exit, "met");
    assert.equal(northstarSummary(many(20), rec(3)).exit, "not met");
  });
});
