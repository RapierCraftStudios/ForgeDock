// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #4773: `forgedock orchestrate --add` reports the Blocked by / Depends on edges the added issues create.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { tmpDir } from "./_tmp.mjs";
import { openBatch, newBatchId } from "../lean/batch.mjs";
import { orchestrateFromCli } from "../engine-cli.mjs";
import { orchestrate } from "../lean/orchestrate.mjs";

// No live schedd: on a host whose daemon runs, `--add` would reach it, and it reads its own batch root, not the test's.
process.env.FORGEDOCK_SCHED_DIR = tmpDir("add-edges-sched-");

const issues = {
  5: { state: "OPEN", body: "Blocked by #6\nDepends on #7 and #8", authorAssociation: "OWNER", author: { login: "o" } },
  6: { state: "OPEN", body: "", authorAssociation: "OWNER", author: { login: "o" } },
  7: { state: "CLOSED" }, // closed target: no edge
  9: { state: "OPEN", body: "Blocked by #6", authorAssociation: "NONE", author: { login: "x" } }, // untrusted author: no edge
  20: { state: "OPEN", body: "Child of #30\nDepends on #30 G3", authorAssociation: "OWNER", author: { login: "o" } }, // #6658
  30: { state: "OPEN", body: "", labels: [{ name: "tracking" }], authorAssociation: "OWNER", author: { login: "o" } },
  40: { state: "OPEN", body: "Depends on #41", authorAssociation: "OWNER", author: { login: "o" } },
  41: { state: "OPEN", body: "Depends on #40", authorAssociation: "OWNER", author: { login: "o" } },
};
const io = { gh: async (a) => { if (a[0] === "api") { const m = /issues\/(\d+)$/.exec(a[1]); const x = m && issues[m[1]]; if (!x) throw new Error("not found"); return `${x.authorAssociation ?? ""}\n`; } const v = issues[a[a.indexOf("view") + 1]]; if (!v) throw new Error("not found"); const { authorAssociation: _a, ...rest } = v; return JSON.stringify(rest); } };

describe("#4773: --add reports the edges it created", () => {
  it("lists trusted Blocked by / Depends on edges to open targets; closed, unresolved and untrusted ones are no-ops", async () => {
    const root = tmpDir("add-edges-"), prev = process.env.FORGEDOCK_BATCH_DIR;
    process.env.FORGEDOCK_BATCH_DIR = root;
    try {
      const id = newBatchId();
      openBatch(root, id).writePlan({ repo: "o/r" });
      const lines = [], log = console.log;
      console.log = (l) => lines.push(String(l));
      let out;
      try { out = await orchestrateFromCli(["--add", id, "5", "6", "9"], { io }).catch((e) => { if (e.code === "batch.not-hosted") return e.result; throw e; }); } finally { console.log = log; }
      assert.deepEqual(out.edges, [{ from: 5, to: 6 }]);
      assert.ok(lines.some((l) => l === `batch ${id}: edges #5 blocked by #6`), lines.join("\n"));
    } finally { if (prev === undefined) delete process.env.FORGEDOCK_BATCH_DIR; else process.env.FORGEDOCK_BATCH_DIR = prev; }
  });
});

describe("#5340: an open out-of-batch prerequisite is pulled in ahead of its dependent", () => {
  it("runs the prerequisite first; no run starts for the dependent before it merges", async () => {
    const started = [], decisions = [];
    const bodies = { 1: "Depends on #2", 2: "" };
    await orchestrate({ issues: [1], parallel: 3, pollMs: 5, trusted: () => true, readBody: async (n) => bodies[n] ?? "", decide: (d) => decisions.push(d),
      issueState: async (n) => (n === 2 ? "OPEN" : "CLOSED"), issueLabels: async () => [],
      runOne: async (n) => { started.push(n); return { terminalReason: "merged" }; } });
    assert.deepEqual(started, [2, 1]);
    assert.ok(decisions.some((d) => /prerequisite #2 is open/.test(d.what)));
  });
});

describe("#6658: tracker edges and cycles at --add", () => {
  const run = async (tokens) => {
    const root = tmpDir("add-edges-6658-"), prev = process.env.FORGEDOCK_BATCH_DIR;
    process.env.FORGEDOCK_BATCH_DIR = root;
    const lines = [], log = console.log;
    try {
      const id = newBatchId();
      openBatch(root, id).writePlan({ repo: "o/r" });
      console.log = (l) => lines.push(String(l));
      return await orchestrateFromCli(["--add", id, ...tokens], { io }).catch((e) => { if (e.code === "batch.not-hosted") return e.result; throw e; });
    } finally { console.log = log; if (prev === undefined) delete process.env.FORGEDOCK_BATCH_DIR; else process.env.FORGEDOCK_BATCH_DIR = prev; }
  };
  it("Child of / Depends on a tracking-labelled issue adds no edge to it", async () => {
    const out = await run(["20"]);
    assert.deepEqual(out.edges, []);
  });
  it("an edge set that forms a cycle is refused and the message names it", async () => {
    await assert.rejects(run(["40", "41"]), (e) => /cycle/.test(e.message) && /#40/.test(e.message) && /#41/.test(e.message));
  });
});
