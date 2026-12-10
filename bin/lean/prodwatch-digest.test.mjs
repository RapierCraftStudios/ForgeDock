// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runDigest, readDigestConfig, collectSections, DIGEST_MARKER } from "./prodwatch-digest.mjs";

const NOW = Date.parse("2026-12-10T12:00:00Z");
const FLAGS = JSON.stringify([{ flag: "a", since: "2026-12-01T00:00:00Z", mode: "percent", percent: 5 }, { flag: "b", since: "2026-12-05T00:00:00Z", mode: "on" }]);
const CFG = (th = {}, over = {}) => ({ flagsCommand: "flags", rollouts: { files: ["x"], days: 14, target: 50 }, thresholds: th, ...over });

function world({ failing = [], flags = FLAGS, missed = [{ number: 5, title: "m", updatedAt: "2026-12-01T00:00:00Z" }], classes = [], asks = true } = {}) {
  const w = { gh: [], issues: [] };
  w.io = {
    gh: async (a) => {
      w.gh.push(a);
      const k = a.slice(0, 2).join(" ");
      if (k === "issue list" && a.includes("--label")) { if (failing.includes("missed")) throw new Error("gh down"); return JSON.stringify(missed); }
      if (k === "issue list" && a.some((x) => String(x).includes("FORGE:OUTCOME_CLASS"))) { if (failing.includes("repeat")) throw new Error("gh down"); return JSON.stringify(classes); }
      if (k === "issue list") return JSON.stringify(w.issues.filter((i) => a.some((x) => String(x).includes(i.marker))).map(({ number, body }) => ({ number, body })));
      if (a[0] === "api") { if (failing.includes("asks")) throw new Error("gh down"); return JSON.stringify([]); }
      if (k === "issue create") { const n = 100 + w.issues.length; const body = a[a.indexOf("--body") + 1]; w.issues.push({ number: n, body, marker: body.includes("FORGE:OWNER_DIGEST_POLICY") ? "FORGE:OWNER_DIGEST_POLICY" : "FORGE:OWNER_DIGEST" }); return `https://github.com/o/r/issues/${n}\n`; }
      if (k === "issue edit") { const i = w.issues.find((x) => String(x.number) === a[2]); i.body = a[a.indexOf("--body") + 1]; return ""; }
      return "";
    },
  };
  w.exec = async () => (failing.includes("exposure") ? { code: 1, stdout: "" } : { code: 0, stdout: flags });
  return w;
}
const run = (w, cfg, o = {}) => runDigest({ repo: "o/r", io: w.io, exec: w.exec, config: cfg, now: NOW, ...o });
const digestBody = (w) => w.issues.find((i) => i.marker === "FORGE:OWNER_DIGEST").body;
const policies = (w) => w.issues.filter((i) => i.marker === "FORGE:OWNER_DIGEST_POLICY");

describe("owner digest (#6649)", () => {
  it("is off without an owner_digest section", async () => {
    const w = world();
    assert.deepEqual(await runDigest({ repo: "o/r", io: w.io, config: readDigestConfig("/nonexistent") }), []);
    assert.equal(w.gh.length, 0);
  });
  it("reads thresholds from forge.yaml; unset thresholds are off", () => {
    const c = readDigestConfig("/r", () => "owner_digest:\n  flags_command: \"x\"\n  outcome_missed: 2\n");
    assert.deepEqual(c.thresholds, { missed: 2 });
    assert.equal(c.flagsCommand, "x");
  });
  it("renders every section with data into one digest issue", async () => {
    const w = world({ classes: [{ number: 9, title: "Outcome class: ci.red", body: "<!-- FORGE:OUTCOME_CLASS -->", createdAt: "2026-12-02T00:00:00Z" }] });
    const rows = await run(w, CFG());
    assert.equal(rows[0].outcome, "digest-created");
    const b = digestBody(w);
    assert.match(b, /Flags below target exposure\n1 total/);
    assert.match(b, /`a`: below_target, 9d/);
    assert.match(b, /Outcomes missed\n1 total, oldest 9d/);
    assert.match(b, /Repeat failure classes\n1 total, oldest 8d/);
    assert.match(b, /Owner-ask backlog\n0 total/);
    assert.equal(w.issues.length, 1);
  });
  for (const sec of ["exposure", "missed", "repeat", "asks"]) {
    it(`an adapter failure marks only ${sec} unavailable`, async () => {
      const w = world({ failing: [sec] });
      const s = await collectSections({ cfg: CFG(), repo: "o/r", io: w.io, exec: w.exec, now: NOW });
      for (const [k, v] of Object.entries(s)) assert.equal(v.available, k !== sec, k);
      await run(w, CFG());
      assert.match(digestBody(w), /unavailable \(/);
    });
  }
  it("updates the same digest in place on a later day, never a second issue", async () => {
    const w = world();
    await run(w, CFG());
    const rows = await run(w, CFG(), { now: NOW + 86_400_000 });
    assert.equal(rows[0].outcome, "digest-updated");
    assert.equal(w.issues.length, 1);
  });
  it("writes once per day", async () => {
    const w = world();
    await run(w, CFG());
    const edits = w.gh.length;
    const rows = await run(w, CFG());
    assert.equal(rows[0].outcome, "digest-skipped");
    assert.equal(w.gh.length, edits + 1); // just the digest lookup
  });
  it("files one policy issue at a crossing, links the digest, and a rerun does not refile", async () => {
    const w = world();
    const rows = await run(w, CFG({ missed: 1, exposure: 5 }));
    assert.equal(rows.filter((r) => r.outcome === "policy-filed").length, 1);
    assert.equal(policies(w).length, 1);
    assert.match(policies(w)[0].body, /Digest: #100/);
    assert.match(digestBody(w), /policy issue #101/);
    await run(w, CFG({ missed: 1, exposure: 5 }), { force: true });
    await run(w, CFG({ missed: 1, exposure: 5 }), { now: NOW + 86_400_000 });
    assert.equal(policies(w).length, 1);
  });
  it("does not refile when the digest state was lost but the policy issue is open", async () => {
    const w = world();
    await run(w, CFG({ missed: 1 }));
    w.issues[0].body = w.issues[0].body.replace(/<!-- FORGE:OWNER_DIGEST_STATE .*? -->\n/, "");
    await run(w, CFG({ missed: 1 }), { force: true });
    assert.equal(policies(w).length, 1);
  });
  it("re-arms after a drop below the threshold without duplicating an open policy issue", async () => {
    const w = world();
    await run(w, CFG({ missed: 1 }));
    const low = world({ missed: [] });
    low.issues = w.issues;
    await run(low, CFG({ missed: 1 }), { force: true });
    await run(w, CFG({ missed: 1 }), { force: true });
    assert.equal(policies(w).length, 1); // the still-open policy issue is reused, not duplicated
  });
  it("an unavailable section does not file or re-arm", async () => {
    const w = world({ failing: ["missed"] });
    await run(w, CFG({ missed: 1 }));
    assert.equal(policies(w).length, 0);
  });
  it("no threshold means no policy issue", async () => {
    const w = world();
    await run(w, CFG());
    assert.equal(policies(w).length, 0);
  });
});
