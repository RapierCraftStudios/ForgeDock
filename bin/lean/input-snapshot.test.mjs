import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { buildInputSnapshot, SNAPSHOT_BODY_MAX_BYTES } from "./input-snapshot.mjs";

const STATE = '<!-- FORGE:STATE\n{"v":1,"terminalReason":"merged","terminalCode":"x","mergedTo":"staging"}\n-->';
const OUTCOME = '<!-- FORGE:OUTCOME {"prod":"fail"} -->';
const iss = (body, extra = {}) => ({ title: "T", body, labels: [{ name: "bug" }], milestone: { title: "M1" }, updatedAt: "2026-01-01T00:00:00Z",
  author: { login: "al" }, comments: [{ author: { login: "bo" }, authorAssociation: "NONE" }, { author: { login: "al" }, authorAssociation: "MEMBER" }], ...extra });

describe("buildInputSnapshot (#6420) R1 R14: generic, repo-independent INPUT_SNAPSHOT record", () => {
  it("drops engine markup and notices", () => {
    const s = buildInputSnapshot(iss(`## Problem\nreal text\n${STATE}\n${OUTCOME}\n<!-- FORGE:NOTICE x -->`));
    const j = JSON.stringify(s);
    for (const bad of ["FORGE:STATE", "FORGE:OUTCOME", "terminalReason", "terminalCode", "mergedTo", "FORGE:"]) assert.ok(!j.includes(bad), bad);
    assert.equal(s.body, "## Problem\nreal text");
    assert.equal(s.body_sha256, createHash("sha256").update(s.body).digest("hex"));
  });
  it("fields", () => {
    const s = buildInputSnapshot(iss("b"));
    assert.deepEqual([s.event, s.snapshot_version, s.title, s.labels, s.milestone, s.comment_count, s.author_association, s.issue_updated_at, s.truncated],
      ["INPUT_SNAPSHOT", 1, "T", ["bug"], "M1", 2, "MEMBER", "2026-01-01T00:00:00Z", false]);
    assert.equal(buildInputSnapshot({ body: null }).author_association, null);
  });
  it("caps at 64 KB and hashes the full stripped body", () => {
    const big = "é".repeat(SNAPSHOT_BODY_MAX_BYTES);
    const s = buildInputSnapshot(iss(big));
    assert.equal(s.truncated, true);
    assert.ok(Buffer.byteLength(s.body) <= SNAPSHOT_BODY_MAX_BYTES);
    assert.equal(s.body_sha256, createHash("sha256").update(big).digest("hex"));
  });
});
