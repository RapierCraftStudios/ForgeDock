// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripComments, extractInlineStyles } from "./design-system-lint.mjs";

describe("design-system-lint stripping", () => {
  it("stripComments removes overlapping comments", () => {
    assert.equal(stripComments("a<!<!-- -->-- x -->b"), "ab");
    assert.equal(stripComments("a<!-- c -->b"), "ab");
  });

  it("extractInlineStyles removes overlapping style tags", () => {
    const css = extractInlineStyles("<style><sty<style>le>a{}</style>");
    assert.ok(!/<\/?style/i.test(css), css);
    assert.match(css, /a\{\}/);
  });

  it("normal document unchanged", () => {
    const html = "<html><body><p>hi</p></body></html>";
    assert.equal(stripComments(html), html);
    assert.equal(
      extractInlineStyles("<style>p{color:red}</style>").trim(),
      "p{color:red}",
    );
  });

  it("CLI still runs when executed directly", () => {
    const dir = mkdtempSync(join(tmpdir(), "dsl-"));
    writeFileSync(join(dir, "s.json"), "{}");
    writeFileSync(join(dir, "p.html"), "<html></html>");
    const r = spawnSync(
      process.execPath,
      [
        new URL("./design-system-lint.mjs", import.meta.url).pathname,
        "--spec",
        join(dir, "s.json"),
        "--html",
        join(dir, "p.html"),
        "--baseline",
      ],
      { encoding: "utf8" },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Summary/);
  });
});
