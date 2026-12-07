// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6476 (R3 of #6036): the lane image version/source the router reported at launch reaches result(), like placedEngine (#5931).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { httpTransport, withImage } from "./sandbox-remote.mjs";

const reply = (routes) => async (url, init) => {
  const key = `${init?.method ?? "GET"} ${new URL(url).pathname}`;
  const data = routes[key];
  return { ok: data !== undefined, status: data !== undefined ? (key.startsWith("POST") ? 201 : 200) : 404, headers: new Headers(), text: async () => JSON.stringify(data ?? {}) };
};

describe("#6476 lane image in the remote result", () => {
  it("a result without image fields gets the version and source placed at launch", async () => {
    const t = httpTransport({ endpoint: "http://pool.test", fetchFn: reply({ "POST /sandboxes": { id: "s1", engine_version: "1.78.0", image_version: "1.78.0", image_source: "pulled" }, "GET /sandboxes/s1/result": { terminalReason: "merged" } }) });
    await t.launch({ id: "s1", command: ["x"] });
    const r = await t.result("s1");
    assert.equal(r.terminalReason, "merged");
    assert.equal(r.engineVersion, "1.78.0");
    assert.equal(r.imageVersion, "1.78.0");
    assert.equal(r.imageSource, "pulled");
  });
  it("the result's own image fields win over the placed ones", async () => {
    const t = httpTransport({ endpoint: "http://pool.test", fetchFn: reply({ "POST /sandboxes": { id: "s2", image_version: "1.77.0", image_source: "built" }, "GET /sandboxes/s2/result": { terminalReason: "merged", image_version: "1.78.0", imageSource: "present" } }) });
    await t.launch({ id: "s2", command: ["x"] });
    const r = await t.result("s2");
    assert.equal(r.imageVersion, "1.78.0");
    assert.equal(r.imageSource, "present");
  });
  it("an agent that reports no image adds nothing; a disk-pressure result stays a deferral", async () => {
    const t = httpTransport({ endpoint: "http://pool.test", fetchFn: reply({ "POST /sandboxes": { id: "s3" }, "GET /sandboxes/s3/result": { terminalReason: "merged" }, "POST /sandboxes/s4": undefined, "GET /sandboxes/s4/result": { disk_pressure: true } }) });
    await t.launch({ id: "s3", command: ["x"] });
    assert.deepEqual(await t.result("s3"), { terminalReason: "merged" });
    const d = await t.result("s4");
    assert.equal(d.terminalReason, "deferred");
    assert.equal("imageVersion" in d, false);
  });
  it("withImage ignores empty values", () => {
    assert.deepEqual(withImage({ a: 1 }, { version: "", source: null }), { a: 1 });
    assert.deepEqual(withImage({ a: 1 }, { version: "2.0.0", source: "built" }), { a: 1, imageVersion: "2.0.0", imageSource: "built" });
  });
});

describe("#6523 repo-defined lane tool recipes in the launch spec", () => {
  it("#6523 settings.laneToolRecipes ride the launch spec next to lane_tools; absent when none", async () => {
    const { remoteProvider } = await import("./sandbox-remote.mjs");
    const specs = [];
    const transport = { async launch(spec) { specs.push(spec); return { id: spec.id }; }, async status() { return "running"; } };
    const mk = (settings) => remoteProvider({ batch: { id: "b" }, repo: "o/r", transport, env: {}, gitIdentity: () => null, settings });
    await mk({ laneTools: ["hadolint"], laneToolRecipes: { hadolint: { versioned: false, steps: ["RUN true"] } } }).start({ issue: 7, args: [] });
    await mk({ laneTools: ["shellcheck"] }).start({ issue: 8, args: [] });
    assert.deepEqual(specs[0].lane_tool_recipes, { hadolint: { versioned: false, steps: ["RUN true"] } });
    assert.equal("lane_tool_recipes" in specs[1], false);
  });
});
