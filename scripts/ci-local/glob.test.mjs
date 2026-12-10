// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { globToRegex } from "./lib.mjs";

const m = (glob, file) => globToRegex(glob).test(file);

describe("globToRegex brackets", () => {
  it("[abc] matches one listed char", () => {
    assert.ok(m("[abc].js", "a.js"));
    assert.ok(!m("[abc].js", "d.js"));
    assert.ok(!m("[abc].js", "ab.js"));
  });
  it("[!a] negates", () => {
    assert.ok(m("[!a].js", "b.js"));
    assert.ok(!m("[!a].js", "a.js"));
  });
  it("[a-z] is a range", () => {
    assert.ok(m("[a-z].js", "m.js"));
    assert.ok(!m("[a-z].js", "M.js"));
    assert.ok(!m("[a-z].js", "-.js"));
  });
  it("[a-] treats a trailing dash literally and does not throw", () => {
    assert.ok(m("[a-].js", "a.js"));
    assert.ok(m("[a-].js", "-.js"));
    assert.ok(!m("[a-].js", "b.js"));
  });
  it("a stray ^ or [ inside brackets is literal", () => {
    assert.ok(m("[a^].js", "^.js"));
    assert.ok(m("[a^].js", "a.js"));
    assert.ok(!m("[a^].js", "b.js"));
    assert.ok(m("[a[].js", "[.js"));
    assert.ok(!m("[a[].js", "b.js"));
  });
  it("a backslash inside brackets is a literal backslash", () => {
    assert.ok(m("[a\\b].js", "\\.js"));
    assert.ok(m("[a\\b].js", "b.js"));
    assert.ok(!m("[a\\b].js", "c.js"));
  });
  it("an unterminated [ is literal", () => {
    assert.ok(m("a[b", "a[b"));
    assert.ok(!m("a[b", "ab"));
  });
  it("a reversed range never throws and is literal", () => {
    assert.doesNotThrow(() => globToRegex("[z-a]"));
    assert.ok(m("[z-a]", "z"));
    assert.ok(m("[z-a]", "-"));
    assert.ok(!m("[z-a]", "m"));
  });
});
