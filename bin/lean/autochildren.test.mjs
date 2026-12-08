// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #4965: auto-add of epic and decomposition children: mode parse, child selection, filters.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseAutoMode, parseAutoModeFlag, parsePollS, selectChildren, readChildList, hostListFields, liveElsewhere, joinsDecomposed, addsEpicChildren, DEFAULT_POLL_S } from "./autochildren.mjs";
import { tmpDir } from "../tests/_tmp.mjs";

describe("#4965 modes", () => {
  it("default is decomposed; unknown yaml values fall back; the flag rejects them", () => {
    assert.equal(parseAutoMode(undefined), "decomposed");
    assert.equal(parseAutoMode("EPIC"), "epic");
    assert.equal(parseAutoMode("bogus"), "decomposed");
    assert.equal(parseAutoModeFlag("all"), "all");
    assert.throws(() => parseAutoModeFlag("bogus"), /--auto-children/);
    assert.equal(parsePollS(undefined), DEFAULT_POLL_S);
    assert.equal(parsePollS("30"), 30);
    assert.equal(parsePollS("0"), DEFAULT_POLL_S);
  });
  it("which modes add epic children and which join decomposed", () => {
    assert.deepEqual(["off", "decomposed", "epic", "all"].map(addsEpicChildren), [false, false, true, true]);
    assert.deepEqual(["off", "decomposed", "epic", "all"].map(joinsDecomposed), [false, true, true, true]);
  });
});

describe("#4965 selectChildren", () => {
  const list = [
    { number: 1, body: "epic", labels: [], subIssues: { nodes: [{ number: 5 }, { number: 9 }] } },
    { number: 2, body: "x\n\n**Parent**: #1", labels: [], authorAssociation: "MEMBER" },
    { number: 3, body: "", labels: [], parent: { number: 1 }, authorAssociation: "MEMBER" },
    { number: 4, body: "**Parent**: #1", labels: [{ name: "needs-human" }], authorAssociation: "MEMBER" },
    { number: 5, body: "", labels: [], authorAssociation: "MEMBER" },
    { number: 6, body: "**Parent**: #77", labels: [], authorAssociation: "MEMBER" },
    { number: 7, body: "**Parent**: #1", labels: [], authorAssociation: "MEMBER" },
  ];
  it("finds children by Parent line, parent field and sub-issues; skips needs-human, closed sub-issues and unrelated", () => {
    assert.deepEqual(selectChildren({ list, roots: [1], skip: [1] }), [2, 3, 5, 7]);
  });
  it("skips issues already in the batch or held elsewhere", () => {
    assert.deepEqual(selectChildren({ list, roots: [1], skip: [1, 2, 7] }), [3, 5]);
  });
  it("an --epic root outside the batch yields its children", () => {
    assert.deepEqual(selectChildren({ list, roots: [77] }), [6]);
  });
  it("#4982 selectChildren drops children of an untrusted author and reports each", () => {
    const l = [
      { number: 1, body: "", labels: [], authorAssociation: "OWNER", subIssues: { nodes: [{ number: 5 }] } },
      { number: 2, body: "**Parent**: #1", labels: [], authorAssociation: "NONE", author: { login: "eve" } },
      { number: 3, body: "**Parent**: #1", labels: [], authorAssociation: "MEMBER" },
      { number: 4, body: "**Parent**: #1", labels: [], author: { login: "app", is_bot: true } },
      { number: 5, body: "", labels: [] },
      { number: 6, body: "", labels: [], parent: { number: 1 } },
    ];
    const skipped = [];
    assert.deepEqual(selectChildren({ list: l, roots: [1], skip: [1], onSkip: (s) => skipped.push(s) }), [3, 4]);
    assert.deepEqual(skipped, [2, 5, 6].map((number) => ({ number, reason: "untrusted author" })));
  });
  it("#4982 readChildList merges the REST author association per issue", async () => {
    const gh = async (a) => a[0] === "api" ? "1\tMEMBER\n" : a.includes("--help") ? "JSON FIELDS\n  number, body, labels, author\n\nEXAMPLES\n" : "[{\"number\":1},{\"number\":2}]";
    assert.deepEqual(await readChildList({ gh, repo: "o/r" }), [{ number: 1, authorAssociation: "MEMBER" }, { number: 2, authorAssociation: undefined }]);
  });
  it("children filed later appear on a later list", () => {
    assert.deepEqual(selectChildren({ list: [...list, { number: 8, body: "**Parent**: #1", labels: [], authorAssociation: "MEMBER" }], roots: [1], skip: [1, 2, 3, 5, 7] }), [8]);
  });
});

describe("#4965 readers", () => {
  const help = (fields) => `Usage\n\nJSON FIELDS\n  ${fields.join(", ")}\n\nEXAMPLES\n  $ gh issue list\n`;
  const fakeGh = (fields, calls) => async (a) => {
    calls.push(a);
    if (a.includes("--help")) return help(fields);
    const j = a[a.indexOf("--json") + 1].split(",");
    const bad = j.find((f) => !fields.includes(f));
    if (bad) throw new Error(`Unknown JSON field: "${bad}"`);
    return "[{\"number\":1}]";
  };
  it("readChildList asks the host gh for its fields, then makes one list call", async () => {
    const calls = [];
    const r = await readChildList({ gh: fakeGh(["number", "body", "labels", "author", "parent", "subIssues", "title"], calls), repo: "o/r" });
    assert.equal(calls.filter((a) => a.includes("--json")).length, 1);
    assert.equal(calls.findLast((a) => a.includes("--json"))[calls.findLast((a) => a.includes("--json")).indexOf("--json") + 1], "number,body,labels,author,parent,subIssues");
    assert.deepEqual(r, [{ number: 1, authorAssociation: undefined }]);
  });
  it("a host gh without parent/subIssues still lists, with the fields it has (children found by Parent line)", async () => {
    const calls = [];
    const gh = fakeGh(["number", "body", "labels", "author", "title"], calls);
    assert.deepEqual(await hostListFields(gh), ["number", "body", "labels", "author"]);
    assert.deepEqual(await readChildList({ gh, repo: "o/r" }), [{ number: 1, authorAssociation: undefined }]);
    assert.equal(calls.findLast((a) => a.includes("--json"))[calls.findLast((a) => a.includes("--json")).indexOf("--json") + 1], "number,body,labels,author");
  });
  it("liveElsewhere holds the unsettled issues of other live batches of the repo only", () => {
    const mk = (o) => ({ readReport: () => o.report ?? null, readPlan: () => ({ repo: o.repo ?? "o/r" }), store: { load: () => ({ order: o.order, results: o.results ?? {} }) } });
    const bs = { a: mk({ order: [1, 2], results: { 1: {} } }), b: mk({ order: [3], report: {} }), c: mk({ order: [4], repo: "x/y" }), self: mk({ order: [5] }) };
    const batchMod = { listBatches: () => Object.keys(bs), openBatch: (_r, id) => bs[id], reopenable: () => false };
    assert.deepEqual([...liveElsewhere({ batchMod, root: "/r", self: "self", repo: "o/r" })], [2]);
  });
});

describe("#4965 forge.yaml and resume", () => {
  it("readAutoChildren reads auto_add_children and its poll; defaults keep today's behaviour", async () => {
    const { readAutoChildren } = await import("../engine-cli.mjs");
    const { writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const d = tmpDir("ac-");
    assert.equal(readAutoChildren(d).mode, "decomposed");
    assert.equal(readAutoChildren(d).pollS, 120);
    writeFileSync(join(d, "forge.yaml"), "orchestration:\n  auto_add_children: epic\n  auto_add_children_poll_s: 30\n");
    assert.equal(readAutoChildren(d).mode, "epic");
    assert.equal(readAutoChildren(d).pollS, 30);
  });
  it("--resume keeps the mode: a resumed batch whose plan carries --auto-children epic --epic 9 adds #9's children", async () => {
    const { openBatch } = await import("./batch.mjs");
    const { orchestrateFromCli } = await import("../engine-cli.mjs");
    const fs = await import("node:fs");
    const { join } = await import("node:path");
    process.env.FORGEDOCK_SCHED_DIR = tmpDir("ac-sched-");
    const work = tmpDir("acb-"), root = join(work, "batches"), launches = join(work, "launches");
    fs.writeFileSync(launches, "");
    const stub = join(work, "stub.mjs");
    fs.writeFileSync(stub, `import { appendFileSync, writeFileSync } from "node:fs";
const a = process.argv.slice(2); const rf = a[a.indexOf("--result-file") + 1];
appendFileSync(${JSON.stringify(launches)}, a[1] + "\\n"); writeFileSync(rf, JSON.stringify({ terminalReason: "merged", pr: 100 + Number(a[1]), cost_usd: 0 }));
`);
    const b = openBatch(root, "b20261101-000000-1");
    b.writePlan({ v: 1, id: b.id, argv: ["1", "--repo", "o/r", "--no-prefilter", "--auto-children", "epic", "--epic", "9"], repo: "o/r", cwd: process.cwd(), created: new Date().toISOString() });
    b.setParallel(2);
    const lists = [];
    const gh = async (a) => {
      if (a[0] === "issue" && a[1] === "list" && a.includes("--help")) return "JSON FIELDS\n  number, body, labels, author, parent, subIssues\n\nEXAMPLES\n";
      if (a[0] === "issue" && a[1] === "list" && a.includes("--state") && a.includes("number,body,labels,author,parent,subIssues")) { lists.push(a); return JSON.stringify([{ number: 9, body: "", labels: [], authorAssociation: "MEMBER" }, { number: 51, body: "**Parent**: #9", labels: [], authorAssociation: "MEMBER" }]); }
      if (a[0] === "api" && /issues\?state=open/.test(a[1])) return "9\tMEMBER\n51\tMEMBER\n";
      if (a.includes("milestone")) return JSON.stringify({ milestone: null });
      if (a[0] === "repo") return "main\n";
      return JSON.stringify({ body: "", state: "OPEN", labels: [], authorAssociation: "MEMBER" });
    };
    const deps = { batchRoot: root, allowTmpfs: true, laneScript: stub, pollMs: 20, orchestration: { breaker: null, maxDeferrals: 3 }, io: { gh: async () => "o/r\n" },
      leanIo: { gh, git: async (a) => (a[0] === "ls-remote" ? "abc\trefs/heads/staging\n" : "") } };
    const l = console.log; console.log = () => {};
    let res;
    try { res = await orchestrateFromCli(["--resume", b.id], deps); } finally { console.log = l; }
    assert.ok(lists.length >= 1, "the child list was read: the epic mode survived the resume");
    assert.deepEqual(res.rows.map((r) => r.issue).sort((x, y) => x - y), [1, 51]);
  });
});
