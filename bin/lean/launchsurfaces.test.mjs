// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseLaunchSurfaces, launchSurfaceNotes } from "./launchsurfaces.mjs";
import { readEnvConfig } from "../engine-cli.mjs";
import { tmpDir } from "../tests/_tmp.mjs";

const run = async ({ command }) => { const r = spawnSync("bash", ["-c", command], { encoding: "utf8" }); return { rc: r.status ?? 127, output: `${r.stdout}${r.stderr}` }; };
const dir = tmpDir("launchsurfaces-");
const fail = join(dir, "fail.sh"); writeFileSync(fail, "echo \"sdk missing: $*\" >&2; exit 1\n");
const pass = join(dir, "pass.sh"); writeFileSync(pass, "exit 0\n");
const cfg = (check) => parseLaunchSurfaces({ mode: "advisory", surfaces: { sdk: { paths: ["api/**"], check }, pricing: { paths: ["web/pricing/**"], check: `bash ${pass}` } } });

describe("parseLaunchSurfaces", () => {
  it("is off when unset, empty or malformed", () => {
    for (const raw of [undefined, null, {}, [], "x", { surfaces: {} }, { surfaces: [] }, { surfaces: { sdk: { paths: ["a/**"] } } }, { surfaces: { sdk: { check: "x" } } }]) assert.equal(parseLaunchSurfaces(raw), null);
  });
  it("coerces mode enforce to advisory and drops surfaces lacking paths or check", () => {
    const c = parseLaunchSurfaces({ mode: "enforce", surfaces: { sdk: { paths: "[api/**, sdk/**]", check: "bash c.sh" }, bad: { paths: ["x"] } } });
    assert.equal(c.mode, "advisory");
    assert.deepEqual(c.surfaces, [{ name: "sdk", paths: ["api/**", "sdk/**"], check: "bash c.sh" }]);
  });
  it("readEnvConfig exposes nothing for a repo without the block", () => {
    assert.equal(readEnvConfig(tmpDir("launchsurfaces-none-")).launchSurfaces, undefined);
  });
});

describe("launchSurfaceNotes", () => {
  it("runs nothing for an untouched surface", async () => {
    let ran = 0;
    assert.deepEqual(await launchSurfaceNotes({ cfg: cfg(`bash ${fail}`), changedFiles: ["README.md"], run: async () => { ran++; return { rc: 0 }; } }), []);
    assert.equal(ran, 0);
  });
  it("a failing check is advisory, with the files as arguments", async () => {
    const r = await launchSurfaceNotes({ cfg: cfg(`bash ${fail}`), changedFiles: ["api/geocode.py", "README.md"], run });
    assert.equal(r.length, 1);
    assert.equal(r[0].outcome, "advisory");
    assert.match(r[0].detail, /sdk missing: api\/geocode\.py/);
  });
  it("an unstartable check (rc 127) and a throwing runner are reported", async () => {
    assert.equal((await launchSurfaceNotes({ cfg: cfg("nonexistent-cmd-xyz"), changedFiles: ["api/a.py"], run }))[0].outcome, "advisory");
    const t = await launchSurfaceNotes({ cfg: cfg("x"), changedFiles: ["api/a.py"], run: async () => { throw new Error("boom"); } });
    assert.match(t[0].detail, /exited 127.*boom/s);
  });
  it("a passing check records pass; several surfaces each run once", async () => {
    const r = await launchSurfaceNotes({ cfg: cfg(`bash ${pass}`), changedFiles: ["api/a.py", "web/pricing/p.tsx"], run });
    assert.deepEqual(r.map((x) => [x.surface, x.outcome]), [["sdk", "pass"], ["pricing", "pass"]]);
  });
});
