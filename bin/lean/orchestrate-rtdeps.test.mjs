// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6568: a runtime Depends on edge to a never-closing host-task tracker clears on a ticked tracker line, a "Dependency satisfied"
// FORGE:DEPENDENCY comment, or an operator --release (not only when the tracker closes).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { orchestrate, trackerLineTicked, satisfiedDepsOf } from "./orchestrate.mjs";
import { openBatch } from "./batch.mjs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const memStore = () => { let st = null; return { load: () => (st ? JSON.parse(JSON.stringify(st)) : null), save: (s) => { st = JSON.parse(JSON.stringify(s)); }, log: () => {}, peek: () => st }; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TRACKER = 1, DEP = 2;

// Issue 2 ends dependency-open on tracker 1 (which needs-human keeps from ever merging); 1 stays parked, so 2 waits behind it.
const run = async (seams, { watchMs = 400 } = {}) => {
  const store = memStore(), ran = [], updates = [];
  let first = true;
  const p = orchestrate({ issues: [DEP], parallel: 1, pollMs: 5, rtPollMs: 5, store, readBody: async () => "", issueState: async () => "OPEN",
    onUpdate: (r) => updates.push(r), ...seams,
    runOne: async (n) => {
      ran.push(n);
      if (n === TRACKER) return { terminalReason: "needs-human", code: "spend.cap", detail: "host item" };
      if (first) { first = false; return { terminalReason: "dependency-open", dependencies: [TRACKER], depLine: "R1 answer the host item", detail: "waits on tracker" }; }
      return { terminalReason: "merged", pr: 9 };
    } });
  await Promise.race([p, sleep(watchMs)]);
  return { ran, updates, store };
};

describe("#6568 runtime edge on a host-task tracker", () => {
  it("pure helpers: line ticked / satisfied comment, with negatives", () => {
    const body = "- [x] R1 answer the host item\n- [ ] R2 other thing #7\n";
    assert.equal(trackerLineTicked(body, "R1 answer the host item", 5), true);
    assert.equal(trackerLineTicked(body, "R2 other thing", 5), false);
    assert.equal(trackerLineTicked(body, "R9 missing", 5), false);
    assert.equal(trackerLineTicked("- [x] done #70\n", "", 7), false);
    assert.equal(trackerLineTicked("- [x] done #7\n", "", 7), true);
    assert.deepEqual(satisfiedDepsOf([{ body: "<!-- FORGE:DEPENDENCY -->\n## Dependency satisfied\n#1 merged" }, { body: "<!-- FORGE:DEPENDENCY -->\n## Waiting on #3" }, { body: "## Dependency satisfied\n#4" }]), [1]);
  });

  it("stays held while the line is unticked and no comment or release exists", async () => {
    const { ran } = await run({ trackerLineTicked: async () => false, satisfiedDeps: async () => [] });
    assert.ok(!ran.includes(DEP) || ran.filter((n) => n === DEP).length === 1, "no second run of the dependent");
    assert.equal(ran.filter((n) => n === DEP).length, 1);
  });

  it("R1: a ticked tracker line releases the dependent", async () => {
    let seen = null;
    const { ran } = await run({ trackerLineTicked: async (d, line) => { seen = { d, line }; return true; }, satisfiedDeps: async () => [] });
    assert.deepEqual(seen, { d: TRACKER, line: "R1 answer the host item" });
    assert.equal(ran.filter((n) => n === DEP).length, 2);
  });

  it("R2: a Dependency satisfied comment releases the dependent", async () => {
    const { ran } = await run({ trackerLineTicked: async () => false, satisfiedDeps: async () => [TRACKER] });
    assert.equal(ran.filter((n) => n === DEP).length, 2);
  });

  it("R3: --release drops the runtime edge (batch file path)", async () => {
    const b = openBatch(mkdtempSync(join(process.env.TMPDIR || tmpdir(), "rt-")), "b1");
    b.releaseIssues([DEP]);
    assert.deepEqual(b.takeEdgeReleases(), [DEP]);
    assert.deepEqual(b.takeEdgeReleases(), []);
    let released = false;
    const { ran } = await run({ trackerLineTicked: async () => false, satisfiedDeps: async () => [], takeEdgeReleases: () => { if (released) return []; released = true; return [DEP]; } });
    assert.equal(ran.filter((n) => n === DEP).length, 2);
  });
});
