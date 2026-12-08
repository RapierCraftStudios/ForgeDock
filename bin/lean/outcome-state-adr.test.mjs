// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (f) => readFileSync(new URL(`../../devdocs/decisions/${f}`, import.meta.url), "utf8");

describe("outcome state ADR (#6647)", () => {
  const adr = read("6647-outcome-state.md");
  it("records the decision and its states", () => {
    assert.match(adr, /^## Decision/m);
    for (const s of ["outcome: pending", "outcome: met", "outcome: missed", "unknown"]) assert.ok(adr.includes(s), s);
  });
  it("is cross-referenced from the outcome decisions", () => {
    for (const f of ["5750-outcome-vs-proposal.md", "6495-outcome-purpose-close.md"]) {
      assert.ok(read(f).includes("6647-outcome-state.md"), f);
      assert.ok(adr.includes(f), f);
    }
  });
});
