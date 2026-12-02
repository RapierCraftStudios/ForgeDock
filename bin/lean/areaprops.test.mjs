// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { AREA_PATHS, AREA_SPEC_DIR, areasOf, areaPropsBlock } from "./areaprops.mjs";

describe("#6410 area detection from changed paths", () => {
  it("maps fixture diffs to orchestration, pool, sandbox", () => {
    assert.deepEqual(areasOf(["bin/lean/schedd.mjs"]), ["orchestration"]);
    assert.deepEqual(areasOf(["bin/engine/admission.mjs", "README.md"]), ["orchestration"]);
    assert.deepEqual(areasOf(["bin/pool/docker.mjs"]), ["pool"]);
    assert.deepEqual(areasOf(["bin/lean/sandbox-remote.mjs"]), ["sandbox"]);
    assert.deepEqual(areasOf(["bin/pool/router.mjs", "bin/lean/sandbox-actions.mjs", "bin/lean/orchestrate.mjs"]), ["orchestration", "pool", "sandbox"]);
  });
  it("normalises paths", () => {
    assert.deepEqual(areasOf(["./bin/pool/disk.mjs"]), ["pool"]);
    assert.deepEqual(areasOf(["bin\\pool\\disk.mjs"]), ["pool"]);
  });
  it("negative examples: other code, docs, tests and lookalikes are no area", () => {
    for (const f of ["src/app.ts", "docs/pool.md", "bin/lean/verifier.mjs", "bin/lean/schedd.test.mjs", "bin/pool/cli.test.mjs", "bin/lean/orchestrate-pause.test.mjs", "bin/lean/sandbox-budget.test.mjs", "bin/lean/schedulers.mjs", "xbin/pool/a.mjs"]) assert.deepEqual(areasOf([f]), [], f);
    assert.deepEqual(areasOf([]), []);
    assert.deepEqual(areasOf(undefined), []);
  });
});

describe("#6410 area property block", () => {
  it("includes the detected area's properties only", () => {
    const b = areaPropsBlock(["pool"]);
    assert.match(b, /<area_properties>/);
    assert.match(b, /## pool/);
    assert.match(b, /file:line/);
    assert.doesNotMatch(b, /## orchestration|## sandbox|install: internal/);
  });
  it("is empty for no area, an unknown area or an unreadable spec", () => {
    assert.equal(areaPropsBlock([]), "");
    assert.equal(areaPropsBlock(["../../etc/passwd", "other"]), "");
    assert.equal(areaPropsBlock(["pool"], { read: () => { throw new Error("ENOENT"); } }), "");
  });
  it("every area has a spec file within the spec-size budget (4096 B) and nothing else is there", () => {
    for (const a of Object.keys(AREA_PATHS)) {
      const n = statSync(`${AREA_SPEC_DIR}${a}.md`).size;
      assert.ok(n > 0 && n <= 4096, `${a}.md ${n} bytes`);
      assert.match(readFileSync(`${AREA_SPEC_DIR}${a}.md`, "utf8"), /file:line/);
    }
    assert.deepEqual(readdirSync(AREA_SPEC_DIR).sort(), Object.keys(AREA_PATHS).map((a) => `${a}.md`).sort());
  });
});
