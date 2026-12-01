// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6296: isNoRepro matches the no-repro marker, not test ids that merely start with it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { isNoRepro } from "./conformance.mjs";

test("the no-repro marker is recognised bare, with a reason, or with a paren", () => {
  for (const r of ["no-repro", "No-Repro", "no-repro: probe ran, saw nothing", "no-repro (config only)", "  no-repro reason here", "no-repro-", "no-repro —", "no-repro— reason", "no-repro - reason"]) assert.equal(isNoRepro(r), true, r);
});
test("test ids that start with no-repro are not the marker", () => {
  for (const r of ["no-repro.test.js::case", "no-repro-foo", "no-repro_case", "no-reproduce", "", null, undefined]) assert.equal(isNoRepro(r), false, String(r));
});
