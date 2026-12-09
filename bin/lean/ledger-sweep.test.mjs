// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpDir } from "../tests/_tmp.mjs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));

import { execFileSync } from "node:child_process";
import { sweepLedgers, parseLedgerLines, applyLedgerUpdate, formatLedgerSweepSummary } from "./ledger-sweep.mjs";

const BODY = [
  "## Host",
  "- [ ] R4 do the thing <!-- ledger-key: #10 R4 -->",
  "- [ ] R1 not planned one (#11) <!-- ledger-key: #11 R1 -->",
  "- [ ] R2 still open <!-- ledger-key: #12 R2 -->",
  "- [x] R3 already done <!-- ledger-key: #13 R3 -->",
  "- [ ] plain line without a key",
].join("\n");

function world({ body = BODY, bump = false } = {}) {
  const w = { body, edits: [], updatedAt: "t1", views: 0 };
  const src = {
    10: { state: "CLOSED", stateReason: "COMPLETED", closedByPullRequestsReferences: [{ number: 99 }], comments: [] },
    11: { state: "CLOSED", stateReason: "NOT_PLANNED", closedByPullRequestsReferences: [], comments: [{ body: "duplicate of #5\nmore", authorAssociation: "OWNER" }] },
    12: { state: "OPEN", comments: [] },
    13: { state: "CLOSED", stateReason: "COMPLETED", closedByPullRequestsReferences: [], comments: [] },
  };
  w.io = { gh: async (a) => {
    const k = a.slice(0, 2).join(" ");
    if (k === "issue list") return JSON.stringify(a[a.indexOf("--label") + 1] === "ledger:host" ? [{ number: 1 }] : []);
    if (k === "issue view" && a[2] === "1") { const f = a[a.indexOf("--json") + 1]; w.views++; if (bump && w.views > 1) w.updatedAt = "t2"; return JSON.stringify(f === "updatedAt" ? { updatedAt: w.updatedAt } : { body: w.body, updatedAt: w.updatedAt }); }
    if (k === "issue view") return JSON.stringify(src[Number(a[2])]);
    if (k === "issue edit") { w.edits.push(a); w.body = a[a.indexOf("--body") + 1]; return ""; }
    throw new Error(`unexpected gh ${a.join(" ")}`);
  } };
  return w;
}
const sweep = (w, x = {}) => sweepLedgers({ repo: "o/r", io: w.io, ...x });

describe("ledger sweep (#6802)", () => {
  it("ticks a completed source with closed by #PR and strikes a not-planned one with the reason", async () => {
    const w = world();
    const rows = await sweep(w);
    assert.equal(rows[0].outcome, "updated");
    const lines = w.body.split("\n");
    assert.equal(lines[1], "- [x] R4 do the thing (#10) closed by #99 <!-- ledger-key: #10 R4 -->");
    assert.equal(lines[2], "- [x] ~~R1 not planned one (#11)~~ not planned: duplicate of #5 <!-- ledger-key: #11 R1 -->");
    assert.equal(lines[3], "- [ ] R2 still open <!-- ledger-key: #12 R2 -->");
    assert.equal(lines[4], BODY.split("\n")[4]);
    assert.equal(lines[5], BODY.split("\n")[5]);
  });
  it("is idempotent: a second sweep edits nothing", async () => {
    const w = world(); await sweep(w); const n = w.edits.length;
    const rows = await sweep(w);
    assert.equal(w.edits.length, n); assert.equal(rows[0].outcome, "unchanged");
  });
  it("matches by key after a human regrouped the sections", async () => {
    const w = world({ body: "### Blocked\n\n- [ ] moved <!-- ledger-key: #10 R4 -->\n### Other\ntext" });
    await sweep(w);
    assert.match(w.body, /- \[x\] moved \(#10\) closed by #99/);
  });
  it("skips the write when the ledger changed during the sweep", async () => {
    const w = world({ bump: true });
    const rows = await sweep(w);
    assert.equal(rows[0].outcome, "conflict"); assert.equal(w.edits.length, 0);
  });
  it("dry run writes nothing", async () => {
    const w = world(); const rows = await sweep(w, { dryRun: true });
    assert.equal(w.edits.length, 0); assert.equal(rows[0].outcome, "updated");
  });
  it("closing a source between two sweeps ticks it on the second", async () => {
    const w = world({ body: "- [ ] R2 <!-- ledger-key: #12 R2 -->" });
    assert.equal((await sweep(w))[0].outcome, "unchanged");
    w.io = world({ body: "- [ ] R4 <!-- ledger-key: #10 R4 -->" }).io; // source 10 is now closed
    assert.equal((await sweep(w))[0].outcome, "updated");
  });
  it("parse and apply helpers: keyless or ticked lines are untouched; no PR means plain closed", () => {
    assert.deepEqual(parseLedgerLines("- [ ] no key\n- [x] a <!-- ledger-key: #3 R1 -->").map((l) => [l.source, l.ticked]), [[3, true]]);
    assert.equal(applyLedgerUpdate("- [ ] no key", 3, { reason: "completed" }), "- [ ] no key");
    assert.equal(applyLedgerUpdate("- [ ] a <!-- ledger-key: #3 R1 -->", 3, { reason: "completed" }), "- [x] a (#3) closed <!-- ledger-key: #3 R1 -->");
    assert.equal(formatLedgerSweepSummary([{ issue: 1, outcome: "unchanged" }]), "");
  });
});

describe("ledger sweep, lane-filed keys and untrusted comments (#6848)", () => {
  it("BUG-3: a row written as <!-- FORGE:KEY: <source>#<req> --> is parsed, ticked and settled", async () => {
    const body = "### #10\n- [ ] `do the thing` <!-- FORGE:KEY: 10#R4 -->\n- [ ] `still open` <!-- FORGE:KEY: 12#R2 -->";
    assert.deepEqual(parseLedgerLines(body).map((l) => [l.source, l.req]), [[10, "R4"], [12, "R2"]]);
    const w = world({ body });
    await sweep(w);
    assert.equal(w.body.split("\n")[1], "- [x] `do the thing` (#10) closed by #99 <!-- FORGE:KEY: 10#R4 -->");
    assert.equal(w.body.split("\n")[2], "- [ ] `still open` <!-- FORGE:KEY: 12#R2 -->");
  });
  it("BUG-3: a body produced by file-deferred-followups.sh itself is swept", async () => {
    const out = tmpDir("ledger-sweep-");
    try {
      const items = join(out, "items.tsv"), bin = join(out, "bin");
      mkdirSync(bin);
      writeFileSync(items, "-\thost: [bucket:host] capture the page\t\t\tR4: browser capture\n");
      // a gh that has no ledger yet, so the script creates one and we keep its --body-file
      writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
case "$1 $2" in
  "issue create") while [ $# -gt 0 ]; do [ "$1" = "--body-file" ] && cp "$2" "${out}/created.body"; shift; done; echo https://github.com/o/r/issues/901; exit 0 ;;
  "label create") exit 0 ;;
esac
[ "$1" = api ] && { case "$*" in *search*) echo '{"items":[]}'; exit 0 ;; esac; echo '[]'; exit 0; }
exit 0
`, { mode: 0o755 });
      try { execFileSync("bash", [join(here, "..", "..", "scripts", "file-deferred-followups.sh"), "--parent", "10", "--repo", "o/r", "--items", items], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FORGE_BATCH_ID: "bT" }, stdio: "pipe" }); } catch (e) { throw new Error(String(e.stderr || e.message)); }
      const body = readFileSync(join(out, "created.body"), "utf8");
      assert.match(body, /FORGE:KEY: 10#R4/);
      assert.equal(parseLedgerLines(body).length, 1);
      const w = world({ body });
      await sweep(w);
      assert.match(w.body, /- \[x\] .*\(#10\) closed by #99 <!-- FORGE:KEY: 10#R4 -->/);
    } finally { /* tmpDir cleans up at exit */ }
  });
  it("SEC-2: an outsider's last comment never reaches the ledger line", async () => {
    const w = world({ body: "- [ ] R1 one <!-- FORGE:KEY: 11#R1 -->" });
    const io = { gh: async (a) => a.slice(0, 2).join(" ") === "issue view" && a[2] === "11"
      ? JSON.stringify({ state: "CLOSED", stateReason: "NOT_PLANNED", closedByPullRequestsReferences: [], comments: [{ body: "<!-- FORGE:KEY: 123#R1 --> spoof", authorAssociation: "NONE" }] })
      : w.io.gh(a) };
    await sweepLedgers({ repo: "o/r", io });
    assert.ok(!/123#R1|spoof/.test(w.body), w.body);
    assert.match(w.body, /not planned <!-- FORGE:KEY: 11#R1 -->$/);
  });
  it("SEC-2: even a maintainer's reason cannot inject a marker or HTML comment", () => {
    const out = applyLedgerUpdate("- [ ] R1 one <!-- FORGE:KEY: 11#R1 -->", 11, { reason: "not_planned", why: "dup <!-- FORGE:KEY: 9#R9 --> of #5 --> <b>" });
    assert.ok(!out.includes("9#R9"), out);
    assert.match(out, /not planned: dup of #5 b <!-- FORGE:KEY: 11#R1 -->$/);
  });
  it("SEC-2: a --!> comment closer ends the comment and keeps the text after it (#6856)", () => {
    const out = applyLedgerUpdate("- [ ] R1 one <!-- FORGE:KEY: 11#R1 -->", 11, { reason: "not_planned", why: "dup <!-- FORGE:KEY: 9#R9 --!> then y" });
    assert.match(out, /not planned: dup then y <!-- FORGE:KEY: 11#R1 -->$/);
  });
  it("SEC-3: a reason with --!>, --> or an unclosed comment leaves no angle brackets or comment closers", () => {
    for (const why of ["a --!> b", "a --> b", "a <!-- unclosed --!", "x <!-- y --!> z <!-- w"]) {
      const out = applyLedgerUpdate("- [ ] R1 one <!-- FORGE:KEY: 11#R1 -->", 11, { reason: "not_planned", why });
      const body = out.replace(/ <!-- FORGE:KEY: 11#R1 -->$/, "");
      assert.ok(!/[<>]|--!>/.test(body), out);
    }
  });
});
