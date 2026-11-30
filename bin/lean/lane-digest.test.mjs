// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "../tests/_tmp.mjs";
import { buildDigest, writeDigest, digestPath } from "./lane-digest.mjs";

const T = { validate: "CONFIRMED", plan: ["ok", "x"], baseSync: ["1 sync(s)", "t: clean"], decisions: ["d"], anomalies: ["a"] };

test("#6338 the digest carries the lane outcome, cost, stages and anomalies", () => {
  const d = buildDigest({ issue: 7, repo: "o/r", reason: "merged", code: 0, T, usage: { cost_usd: 1.5, input: 3, output: 4 }, files: ["a.js"], wallMs: 9 });
  assert.equal(d.reason, "merged"); assert.equal(d.cost_usd, 1.5); assert.deepEqual(d.files, ["a.js"]);
  assert.equal(d.stages.plan, "ok x"); assert.deepEqual(d.anomalies, ["a"]); assert.deepEqual(d.base_sync, ["1 sync(s)", "t: clean"]);
});

test("#6338 the digest lands beside the run log under the owner__repo__n name, atomically, and a write failure never throws", () => {
  const dir = tmpDir("digest");
  const p = writeDigest({ issue: 7, repo: "o/r", reason: "needs-human", T }, { dir });
  assert.equal(p, digestPath(dir, 7, "o/r"));
  assert.deepEqual(readdirSync(dir), ["o__r__7.digest.json"]);
  assert.equal(JSON.parse(readFileSync(join(dir, "o__r__7.digest.json"), "utf8")).reason, "needs-human");
  assert.equal(writeDigest({ issue: 7, repo: "o/r", reason: "x" }, { dir, write: () => { throw new Error("disk"); } }), null);
});
