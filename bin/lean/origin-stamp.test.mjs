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
  it("no non-test bin file runs `issue create` without stampBody", () => {
    const bad = [];
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      const creates = (src.match(/["']issue["'],\s*["']create["']/g) ?? []).length;
      const stamps = (src.match(/stampBody\(/g) ?? []).length;
      if (creates > stamps) bad.push(`${f.slice(ROOT.length + 1)}: ${creates} create vs ${stamps} stampBody`);
    }
    assert.deepEqual(bad, []);
  });
});
