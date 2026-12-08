// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { sweepRollups, formatRollupSummary, ROLLUP_MISS_MARKER, ROLLUP_RUN_MARKER } from "./rollup-runner.mjs";
import { tickItemAt, itemStates } from "./postdeploy-check.mjs";

const NOW = Date.UTC(2026, 11, 8, 6);
const CHECKS = JSON.stringify({ good: { run: "echo good", timeout: 5 }, bad: { run: "echo bad", timeout: 5 }, slow: { run: "echo slow", timeout: 5 } });
const item = (id, why) => `- [ ] \`${id}: quote\` — post-deploy: ${why}`;
const rollupBody = (items) => `<!-- FORGE:POSTDEPLOY_ROLLUP: default -->\n## Checklist\n\n${items.join("\n")}\n`;

function world(body, { comments = [], existingMiss = [] } = {}) {
  const w = { gh: [], spawned: [], body };
  const author = { login: "rapiercraft-forgedock" };
  w.io = {
    gh: async (a) => {
      w.gh.push(a);
      if (a[0] === "api") return w.assoc ?? "7\tCONTRIBUTOR";
      if (a[0] === "issue" && a[1] === "list" && a.includes("open")) return JSON.stringify([{ number: 7, body: w.body, author, comments }]);
      if (a[0] === "issue" && a[1] === "list") return JSON.stringify(existingMiss);
      if (a[0] === "issue" && a[1] === "edit") w.body = a[a.indexOf("--body") + 1];
      if (a[0] === "issue" && a[1] === "create") return "https://github.com/o/r/issues/99\n";
      return "";
    },
    git: async (a) => { if (a[0] === "show") return CHECKS; return ""; },
  };
  w.spawn = async (o) => {
    w.spawned.push(o.run);
    if (o.run === "echo bad") return { code: 1, stdout: "rate 0.31 < 0.50", stderr: "" };
    if (o.run === "echo slow") return { timedOut: true, stdout: "", stderr: "" };
    return { code: 0, stdout: "rate 0.62 >= 0.50", stderr: "" };
  };
  w.run = (extra = {}) => sweepRollups({ repo: "o/r", cwd: "/repo", io: w.io, now: () => NOW, config: { env: [], timeoutS: 5 }, env: {}, spawn: w.spawn, ...extra });
  w.calls = (k) => w.gh.filter((a) => a[0] === "issue" && a[1] === k);
  return w;
}
// resolveDefaultBranch reads forge.yaml in cwd; fall back to gh repo view
const withDef = (w) => { const g = w.io.gh; w.io.gh = async (a) => (a[0] === "repo" ? "main\n" : g(a)); return w; };

describe("rollup runner (#6716)", () => {
  it("pass: ticks the box with the numbers and closes the rollup when all are ticked", async () => {
    const w = withDef(world(rollupBody([item("R1", "[check:good] due:2026-11-20")])));
    const rows = await w.run();
    assert.equal(rows[0].closed, true);
    assert.match(w.body, /\[x\] `R1: quote`.*measured 2026-12-08: rate 0\.62/);
    assert.equal(w.calls("close").length, 1);
    const summary = w.calls("comment")[0][w.calls("comment")[0].indexOf("--body") + 1];
    assert.ok(summary.includes(`<!-- ${ROLLUP_RUN_MARKER} -->`) && summary.includes("rate 0.62"));
    assert.equal(w.calls("comment").length, 1);
  });

  it("miss: files exactly one follow-up with the numbers, leaves the box open, and does not refile", async () => {
    const w = withDef(world(rollupBody([item("R1", "[check:bad]")])));
    const rows = await w.run();
    assert.equal(w.calls("create").length, 1);
    assert.ok(w.calls("create")[0].join(" ").includes("rate 0.31"));
    assert.match(w.body, /\[ \] `R1/);
    assert.equal(rows[0].closed, false);
    const marker = `<!-- ${ROLLUP_MISS_MARKER} rollup=7 check=bad -->`;
    const again = withDef(world(rollupBody([item("R1", "[check:bad]")]), { existingMiss: [{ number: 55, body: marker }] }));
    const r2 = await again.run();
    assert.equal(again.calls("create").length, 0);
    assert.equal(r2[0].missed[0].filed, 55);
  });

  it("stale: a check that times out ticks the item 'stale: reason'", async () => {
    const w = withDef(world(rollupBody([item("R1", "[check:slow]")])));
    const rows = await w.run();
    assert.match(w.body, /\[x\] `R1: quote`.*stale: check slow timed out/);
    assert.equal(rows[0].stale.length, 1);
    assert.equal(rows[0].closed, true);
  });

  it("check-less items are reported in the summary and keep the rollup open; not-due items are not run", async () => {
    const w = withDef(world(rollupBody([item("R1", "owner action"), item("R2", "[check:good] due:2026-12-20"), item("R3", "[check:nosuch]")])));
    const rows = await w.run();
    assert.equal(rows[0].noCheck.length, 2);
    assert.equal(rows[0].notDue.length, 1);
    assert.deepEqual(w.spawned, []);
    const summary = w.calls("comment")[0][w.calls("comment")[0].indexOf("--body") + 1];
    assert.equal((summary.match(/no runnable check:/g) ?? []).length, 2);
    assert.match(summary, /not due `good` until 2026-12-20/);
    assert.equal(w.calls("close").length, 0);
    assert.match(formatRollupSummary(rows), /#7 ticked 0 missed 0 stale 0 not-due 1 no-check 2$/);
  });

  it("daily gate: a rollup summarised within minIntervalMs is skipped; an untrusted rollup is ignored", async () => {
    const recent = [{ body: `<!-- ${ROLLUP_RUN_MARKER} -->`, createdAt: new Date(NOW - 3600e3).toISOString(), author: { login: "rapiercraft-forgedock" }, authorAssociation: "CONTRIBUTOR" }];
    const w = withDef(world(rollupBody([item("R1", "[check:good]")]), { comments: recent }));
    const rows = await w.run({ minIntervalMs: 20 * 3600e3 });
    assert.equal(rows[0].skipped, "ran recently");
    assert.deepEqual(w.spawned, []);
    const stranger = withDef(world(rollupBody([item("R1", "[check:good]")])));
    const g = stranger.io.gh;
    stranger.io.gh = async (a) => (a[0] === "issue" && a[1] === "list" && a.includes("open") ? JSON.stringify([{ number: 7, body: stranger.body, author: { login: "rando" }, comments: [] }]) : a[0] === "api" ? "7\tNONE" : g(a));
    assert.deepEqual(await stranger.run(), []);
  });

  it("dry run writes nothing; tickItemAt ticks only the indexed item", async () => {
    const w = withDef(world(rollupBody([item("R1", "[check:good]")])));
    await w.run({ dryRun: true });
    assert.equal(w.gh.filter((a) => ["edit", "comment", "close", "create"].includes(a[1])).length, 0);
    const b = tickItemAt(rollupBody([item("R1", "a"), item("R2", "b")]), 1, "stale: gone");
    assert.deepEqual(itemStates(b).map((t) => t.done), [false, true]);
  });
});
