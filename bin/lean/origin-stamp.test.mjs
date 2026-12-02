// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6414: the FORGE:ORIGIN stamp, and a guard that no pipeline code opens an issue without it.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { originRecord, stampBody, parseOrigin } from "./origin-stamp.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("originRecord", () => {
  it("run id or phase in the environment is pipeline", () => {
    assert.deepEqual(originRecord({}, { FORGE_RUN: "r1", FORGE_PHASE: "build", FORGE_ISSUE: "7" }), { v: 1, by: "pipeline", phase: "build", parent: 7, run: "r1" });
    assert.equal(originRecord({}, { FORGE_PHASE: "x" }).by, "pipeline");
  });
  it("an agent session marker without a run is session; nothing is human", () => {
    assert.equal(originRecord({}, { CLAUDE_CODE_SESSION_ID: "s" }).by, "session");
    assert.deepEqual(originRecord({}, {}), { v: 1, by: "human", phase: null, parent: null, run: null });
  });
  it("a run id outranks a session marker; unrelated env is human (negative)", () => {
    assert.equal(originRecord({}, { FORGE_RUN: "r", CLAUDE_CODE_SESSION_ID: "s" }).by, "pipeline");
    assert.equal(originRecord({}, { HOME: "/h", FORGE_REPO: "o/r" }).by, "human");
  });
});

describe("stampBody / parseOrigin", () => {
  it("a string phase stamps by pipeline with the parent, and is idempotent", () => {
    const b = stampBody("body", "decompose", { parent: 12 }, {});
    assert.deepEqual(parseOrigin(b), { v: 1, by: "pipeline", phase: "decompose", parent: 12, run: null });
    assert.equal(stampBody(b, "x", {}, {}), b);
  });
  it("parseOrigin rejects absent, malformed and unknown-by stamps", () => {
    assert.equal(parseOrigin("no stamp"), null);
    assert.equal(parseOrigin("<!-- FORGE:ORIGIN {bad -->"), null);
    assert.equal(parseOrigin('<!-- FORGE:ORIGIN {"by":"robot"} -->'), null);
  });
});

describe("R3: every pipeline issue-creation call site goes through the stamp", () => {
  const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === "node_modules" ? [] : walk(join(d, e.name))) : [join(d, e.name)]));
  const files = walk(join(ROOT, "bin")).filter((f) => /\.mjs$/.test(f) && !/\.test\.mjs$/.test(f));
  it("every `issue create` statement carries stampBody, and no edit or comment does", () => {
    const bad = [];
    for (const f of files) {
      const src = readFileSync(f, "utf8"), name = f.slice(ROOT.length + 1);
      for (const m of src.matchAll(/["']issue["'],\s*["'](create|edit|comment)["']/g)) {
        const stmt = src.slice(m.index, m.index + 900).split(/;\s*\n|\n\s*\n/)[0];
        const stamped = /stampBody\(/.test(stmt.split(/\]\)\)?[;,)]/)[0]);
        if (m[1] === "create" && !stamped) bad.push(`${name}: create at offset ${m.index} is not stamped`);
        if (m[1] !== "create" && stamped) bad.push(`${name}: ${m[1]} must not carry an origin stamp`);
      }
    }
    assert.deepEqual(bad, []);
  });
  it("scripts that open issues stamp them (origin-stamp.mjs), bar comments and dry-run echoes", () => {
    const sfiles = readdirSync(join(ROOT, "scripts")).filter((f) => /\.(sh|mjs)$/.test(f) && !/\.test\./.test(f));
    const bad = [];
    for (const f of sfiles) {
      const src = readFileSync(join(ROOT, "scripts", f), "utf8");
      const code = src.split("\n").filter((l) => !/^\s*#/.test(l) && !/\b(echo|printf)\b/.test(l) && !/^\s*\/\//.test(l)).join("\n");
      if (/gh issue create|["']issue["'],\s*["']create["']/.test(code) && !/origin-stamp/.test(src)) bad.push(f);
    }
    assert.deepEqual(bad, []);
  });
  it("the guard catches a raw create and a stamped edit (negative examples)", () => {
    assert.ok(!/stampBody\(/.test('gh(["issue", "create", "--body", body])'));
    assert.ok(/stampBody\(/.test('gh(["issue", "edit", "1", "--body", stampBody(b, "x")])'));
  });
});
