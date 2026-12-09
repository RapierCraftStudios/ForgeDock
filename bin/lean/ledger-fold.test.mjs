// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRows, dedupeRows, foldInto, foldFollowups, followupsFromCli } from "./ledger-fold.mjs";

const tracker = (batch) => `## Problem\n\n### #100\n<!-- FORGE:DEFERRED_FROM: #100 -->\n\n- [ ] \`R4: measure latency\` — later\n- [x] \`R5: done\`\n- [ ] \`R6: capture\`\n\n<!-- FORGE:HOST_BATCH: ${batch} -->\n`;

test("parseRows keys rows by source and requirement id", () => {
  const r = parseRows(tracker("b1"));
  assert.deepEqual(r.map((x) => x.key), ["#100 R4", "#100 R5", "#100 R6"]);
  assert.equal(r[1].checked, true);
});

test("foldInto appends only unchecked rows, with markers, once", () => {
  const a = foldInto("## L\n\n### #100\n- [ ] `R6: capture regrouped` <!-- ledger-key: #100 R6 -->\n", tracker("b1"), "100");
  assert.equal(a.added, 1);
  assert.match(a.body, /R4: measure latency.* <!-- ledger-key: #100 R4 -->/);
  assert.equal(foldInto(a.body, tracker("b1"), "100").added, 0);
});

test("dedupeRows removes identical source#R rows", () => {
  const d = dedupeRows("### #1\n- [ ] `R1: a`\n### #2\n- [ ] `R9: b`\n### #1\n- [ ] `R1: a again`\n");
  assert.equal(d.removed, 1);
  assert.equal(parseRows(d.body).length, 2);
});

function fakeGh(issues) {
  const calls = [];
  const gh = (args) => {
    calls.push(args);
    if (args[0] === "issue" && args[1] === "list") {
      const label = args[args.indexOf("--label") + 1];
      return JSON.stringify(issues.filter((i) => i.state !== "closed" && i.labels.some((l) => l.name === label)));
    }
    if (args[1] === "view") return JSON.stringify({ body: issues.find((i) => i.number === Number(args[2])).body });
    if (args[1] === "edit") issues.find((i) => i.number === Number(args[2])).body = args[args.indexOf("--body") + 1];
    if (args[1] === "close") issues.find((i) => i.number === Number(args[2])).state = "closed";
    if (args[1] === "create") { issues.push({ number: 900, body: args[args.indexOf("--body") + 1], labels: [{ name: "ledger:host" }] }); return "https://github.com/o/r/issues/900\n"; }
    return "";
  };
  return { gh, calls };
}

test("fold: two batches land in one ledger, trackers closed not planned, second run is a no-op", () => {
  const issues = [
    { number: 10, body: tracker("b1"), labels: [{ name: "followup:host" }] },
    { number: 11, body: tracker("b2"), labels: [{ name: "followup:host" }] },
    { number: 5, body: "## L\n", labels: [{ name: "ledger:host" }] },
  ];
  const { gh, calls } = fakeGh(issues);
  const [r] = foldFollowups({ gh, kinds: ["host"] });
  assert.equal(r.ledger, 5);
  assert.deepEqual(r.folded.map((f) => f.added), [2, 0]);
  assert.equal(parseRows(issues[2].body).length, 2);
  assert.ok(calls.some((c) => c[1] === "comment" && c[2] === "10" && c.includes("Rolled into living ledger #5")));
  assert.ok(calls.some((c) => c[1] === "close" && c.includes("not planned")));
  assert.equal(calls.some((c) => c[1] === "create"), false);
  const again = foldFollowups({ gh, kinds: ["host"] });
  assert.deepEqual(again[0].folded, []);
});

test("fold creates exactly one ledger when missing; dry-run writes nothing", () => {
  const mk = () => [{ number: 10, body: tracker("b1"), labels: [{ name: "followup:host" }] }];
  const dry = fakeGh(mk());
  foldFollowups({ gh: dry.gh, kinds: ["host"], dryRun: true });
  assert.equal(dry.calls.filter((c) => ["create", "edit", "close"].includes(c[1])).length, 0);
  const live = fakeGh(mk());
  const [r] = foldFollowups({ gh: live.gh, kinds: ["host"] });
  assert.equal(r.created, true);
  assert.equal(r.ledger, 900);
  assert.equal(live.calls.filter((c) => c[0] === "issue" && c[1] === "create").length, 1);
});

test("followupsFromCli rejects an unknown subcommand and a dry-run writes nothing", async () => {
  await assert.rejects(() => followupsFromCli(["bogus"]), /usage: forgedock followups fold/);
  const f = fakeGh([{ number: 10, body: tracker("b1"), labels: [{ name: "followup:host" }] }, { number: 5, body: "## L\n", labels: [{ name: "ledger:host" }] }]);
  const out = [];
  await followupsFromCli(["fold", "--dry-run", "--kind", "host"], { gh: f.gh, log: (m) => out.push(m) });
  assert.equal(f.calls.filter((c) => ["create", "edit", "close", "comment"].includes(c[1])).length, 0);
  assert.ok(out.some((m) => /DRY_RUN/.test(m)));
});

test("negative: a tracker without the batch marker is not folded", () => {
  const f = fakeGh([{ number: 10, body: "- [ ] `R1: x`\n", labels: [{ name: "followup:host" }] }, { number: 5, body: "## L\n", labels: [{ name: "ledger:host" }] }]);
  const [r] = foldFollowups({ gh: f.gh, kinds: ["host"] });
  assert.deepEqual(r.folded, []);
});

test("fold reads lane-filed FORGE:KEY rows: same source+req dedupes with a ledger-key row (#6848)", () => {
  const body = "- [ ] `a` <!-- FORGE:KEY: 10#R4 -->\n- [ ] `a again` <!-- ledger-key: #10 R4 -->";
  assert.equal(parseRows(body)[0].key, "#10 R4");
  assert.equal(dedupeRows(body).removed, 1);
});
