// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { escalateClasses, readClassConfig, signaturesOf, dirAreaOf } from "./outcomeclass.mjs";
import { OUTCOME_MARKER } from "./outcomestate.mjs";

const rec = (state, o = {}) => ({ authorAssociation: "OWNER", author: { login: "bot" }, body: `<!-- ${OUTCOME_MARKER} -->\n## Outcome: ${state}\n${JSON.stringify({ state, check: "x", metric: "m", baseline: 10, observed: 12, at: "2026-11-01T00:00:00Z", ...o })}\n` });
const closure = (n, sig, state, o = {}) => ({ number: n, title: `symptom ${n}`, body: `[class:${sig}] broke`, state: "CLOSED", labels: [{ name: `outcome:${state}` }], comments: [rec(state, { at: `2026-11-0${n}T00:00:00Z` })], closedByPullRequestsReferences: [], ...o });

function world(issues, { existing = [], open = [] } = {}) {
  const w = { gh: [], existing: [...existing] };
  w.io = {
    gh: async (a) => {
      w.gh.push(a);
      const k = a.slice(0, 2).join(" ");
      if (k === "issue list" && a.includes("--search")) return JSON.stringify(w.existing);
      if (k === "issue list" && a.includes("closed")) { const l = a[a.indexOf("--label") + 1]; return JSON.stringify(issues.filter((i) => i.labels.some((x) => x.name === l))); }
      if (k === "issue list") return JSON.stringify(open);
      if (k === "issue create") { w.existing.push({ number: 99, state: "OPEN", body: a[a.indexOf("--body") + 1] }); return "https://github.com/o/r/issues/99\n"; }
      if (k === "issue edit") { w.existing[0].body = a[a.indexOf("--body") + 1]; return ""; }
      if (k === "issue comment") { const t = issues.find((i) => String(i.number) === a[2]); t?.comments.push({ body: a[a.indexOf("--body") + 1] }); return ""; }
      if (k === "pr view") return JSON.stringify({ title: "fix it", files: [{ path: "src/pay/a.ts" }] });
      return "";
    },
  };
  return w;
}
const cfg = { threshold: 3 };
const kinds = (w, k) => w.gh.filter((a) => a.slice(0, 2).join(" ") === k);

describe("outcome class escalation (#6648)", () => {
  for (const [vocab, sig] of [["outcome codes", "ci.red"], ["domain classes", "checkout-latency"]]) {
    it(`${vocab}: N-1 closures open nothing`, async () => {
      const w = world([closure(1, sig, "missed"), closure(2, sig, "missed")]);
      assert.deepEqual(await escalateClasses({ repo: "o/r", io: w.io, config: cfg }), []);
      assert.equal(kinds(w, "issue create").length, 0);
    });
    it(`${vocab}: N closures with the metric red open one class issue with the pack and link the symptoms`, async () => {
      const w = world([1, 2, 3].map((n) => closure(n, sig, "missed", { closedByPullRequestsReferences: [{ number: 40 + n }] })), { open: [{ number: 7, title: "again", body: `[class:${sig}]`, labels: [], comments: [] }] });
      const rows = await escalateClasses({ repo: "o/r", io: w.io, config: cfg });
      const row = rows.find((r) => r.signature === sig);
      assert.equal(row.outcome, "class-opened"); assert.equal(row.class, 99);
      const body = kinds(w, "issue create")[0][kinds(w, "issue create")[0].indexOf("--body") + 1];
      assert.ok(body.includes(`Signature: \`${sig}\``) && body.includes("PR #41") && body.includes("observed 12") && body.includes("fix it"));
      assert.equal(kinds(w, "issue create").length, rows.filter((r) => r.outcome === "class-opened").length);
      assert.deepEqual([...row.linked].sort(), [1, 2, 3, 7]); // closures and the later open symptom, no label or lane touched
      assert.equal(kinds(w, "issue edit").length, 0);
    });
    it(`${vocab}: N closures with the metric met open nothing`, async () => {
      const w = world([closure(1, sig, "missed"), closure(2, sig, "missed"), closure(3, sig, "met")]);
      assert.deepEqual(await escalateClasses({ repo: "o/r", io: w.io, config: cfg }), []);
      assert.equal(kinds(w, "issue create").length, 0);
    });
  }

  it("a rerun updates in place or leaves it, never a duplicate or a second pointer", async () => {
    const issues = [1, 2, 3].map((n) => closure(n, "ci.red", "missed"));
    const w = world(issues);
    await escalateClasses({ repo: "o/r", io: w.io, config: cfg });
    issues.push(closure(4, "ci.red", "missed"));
    const again = await escalateClasses({ repo: "o/r", io: w.io, config: cfg });
    assert.equal(kinds(w, "issue create").length, 1);
    assert.equal(again[0].outcome, "class-updated"); assert.equal(kinds(w, "issue edit").length, 1);
    const third = await escalateClasses({ repo: "o/r", io: w.io, config: cfg });
    assert.equal(third[0].outcome, "class-unchanged"); assert.equal(kinds(w, "issue edit").length, 1);
  });

  it("label-only closures (no trusted record) with a Signature line still escalate", async () => {
    const w = world([1, 2, 3].map((n) => ({ number: n, title: `t${n}`, body: `Signature: db.timeout`, state: "CLOSED", labels: [{ name: "outcome:missed" }], comments: [], closedAt: `2026-11-0${n}T00:00:00Z` })));
    const rows = await escalateClasses({ repo: "o/r", io: w.io, config: cfg });
    assert.equal(rows[0].outcome, "class-opened"); assert.equal(rows[0].signature, "db.timeout");
  });

  it("is off without forge.yaml outcome_class, and reads the threshold", async () => {
    assert.deepEqual(await escalateClasses({ repo: "o/r", io: world([]).io, config: null }), []);
    assert.equal(readClassConfig("/x", () => "name: a\n"), null); // #6919: no section, no escalation
    assert.equal(readClassConfig("/x", () => { throw new Error("ENOENT"); }), null);
    assert.equal(readClassConfig("/x", () => "outcome_class:\n  enabled: false\n"), null);
    assert.deepEqual(readClassConfig("/x", () => "outcome_class:\n  threshold: 5\n"), { threshold: 5 });
    assert.deepEqual(readClassConfig("/x", () => "outcome_class:\n  enabled: true\n"), { threshold: 3 });
  });

  it("signatures are generic: explicit class, label, check id, outcome code; area from paths", () => {
    assert.deepEqual(signaturesOf({ body: "[class:Cache-Miss]" }), ["cache-miss"]);
    assert.deepEqual(signaturesOf({ labels: [{ name: "class:db.timeout" }] }), ["db.timeout"]);
    assert.deepEqual(signaturesOf({ title: "x" }, { check: "lat" }), ["lat"]);
    assert.deepEqual(signaturesOf({ title: "stuck on review.escalated again" }), ["review.escalated"]);
    assert.equal(dirAreaOf("src/pay/a.ts"), "src/pay"); assert.equal(dirAreaOf("README.md"), ".");
  });

  it("does not invent a signature from prose, a plain version number or a bare word", () => {
    assert.deepEqual(signaturesOf({ title: "fix the thing in v1.2 please", body: "nothing structured here" }), []);
    assert.deepEqual(signaturesOf({ title: "x", labels: [{ name: "bug" }, { name: "outcome:missed" }] }), []);
  });
});
