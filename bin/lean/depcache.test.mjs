// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/** #4220 shared dependency cache: JS (pnpm/npm) and Python (uv/poetry) fixture repos, fake installers (no real tools). */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { mkdirSync, writeFileSync, readFileSync, existsSync, statSync, lstatSync, readlinkSync, readdirSync, symlinkSync, rmSync, renameSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpDir } from "../tests/_tmp.mjs";
import { join, dirname, relative } from "node:path";
import { makeDepCache } from "./depcache.mjs";
import { prepareToolchain } from "./toolchain.mjs";

const scratch = () => tmpDir("fd-depcache-");
const put = (p, text, mode) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text, mode ? { mode } : undefined); };
/** Replace a file the way package managers do (tmp + rename), never writing into the existing inode. */
const replace = (p, text) => { put(`${p}.new`, text); renameSync(`${p}.new`, p); };

const FIXTURES = {
  pnpm(wt, lock = "lockfileVersion: 9\nlodash: 4.17.21\n") {
    put(join(wt, "package.json"), '{"name":"web","private":true}');
    put(join(wt, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
    put(join(wt, "packages/a/package.json"), '{"name":"a"}');
    put(join(wt, "pnpm-lock.yaml"), lock);
  },
  npm(wt, lock = '{"lockfileVersion":3,"packages":{"node_modules/left-pad":{"version":"1.3.0"}}}') {
    put(join(wt, "package.json"), '{"name":"app"}');
    put(join(wt, "package-lock.json"), lock);
  },
  uv(wt, lock = 'version = 1\n[[package]]\nname = "requests"\nversion = "2.32.0"\n') {
    put(join(wt, "pyproject.toml"), '[project]\nname = "proj"\nversion = "0.1.0"\n');
    put(join(wt, "uv.lock"), lock);
  },
  poetry(wt, lock = '[[package]]\nname = "requests"\nversion = "2.32.0"\n') {
    put(join(wt, "pyproject.toml"), '[tool.poetry]\nname = "proj"\nversion = "0.1.0"\n');
    put(join(wt, "poetry.lock"), lock);
  },
};
const LOCKFILE = { pnpm: "pnpm-lock.yaml", npm: "package-lock.json", uv: "uv.lock", poetry: "poetry.lock" };

/** Fake package managers: write what a real install leaves behind, including the absolute paths that need rewriting. */
function fakeExec({ failInstall = false, failRepair = false, installDelayMs = 0, rewriteState = false, pythons = null } = {}) {
  const calls = [];
  const venv = (cwd, lock) => {
    const v = join(cwd, ".venv");
    if (!existsSync(join(v, "pyvenv.cfg"))) put(join(v, "pyvenv.cfg"), "home = /usr/bin\n");
    // Satisfied dependencies are left alone (a warm sync over a complete venv); only missing files are written.
    const once = (p, text, mode) => { if (!existsSync(p)) put(p, text, mode); };
    once(join(v, "lib/python3.12/site-packages/requests/__init__.py"), `# ${lock.length}\n`);
    once(join(v, "bin/pytest"), `#!${v}/bin/python\nimport pytest\n`, 0o755);
    once(join(v, "bin/activate"), `VIRTUAL_ENV='${v}'\n`);
    if (!existsSync(join(v, "bin/python"))) symlinkSync("/usr/bin/python3", join(v, "bin/python"));
    replace(join(v, "lib/python3.12/site-packages/_proj.pth"), `${cwd}/src\n`); // editable project: per worktree
  };
  const exec = async (cmd, args, { cwd } = {}) => {
    let via = null; // #5651: `<python> -m poetry ...` is recorded as the poetry call it wraps, with the interpreter in `via`
    if (/^python/.test(cmd) && args[0] === "-m" && args[1] === "poetry") { via = cmd; cmd = "poetry"; args = args.slice(2); if (pythons && args[0] === "--version") return "Poetry 1.8.0\n"; }
    calls.push({ cmd, args: [...args], cwd, via });
    if (cmd === "git" && args[0] === "ls-files") {
      const out = [];
      const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { if (e.name === "node_modules" || e.name.startsWith(".")) continue; const p = join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name === "package.json") out.push(relative(cwd, p)); } };
      walk(cwd);
      return out.join("\0");
    }
    if (pythons && /^python/.test(cmd)) {
      if (args[0] === "--version" && pythons[cmd]) return `Python ${pythons[cmd]}\n`;
      throw Object.assign(new Error(`spawn ${cmd} ENOENT`), { code: "ENOENT" });
    }
    if (cmd === "uv" && args[0] === "python") throw Object.assign(new Error("spawn uv ENOENT"), { code: "ENOENT" });
    if (cmd === "poetry" && args[0] === "env") return "";
    if (args[0] === "--version") return cmd === "node" ? "v22.1.0\n" : "Python 3.12.3\n";
    const full = (cmd === "pnpm" && args.includes("--frozen-lockfile") && !args.includes("--offline")) || (cmd === "npm" && args[0] === "ci")
      || (cmd === "uv" && args[0] === "venv") || (cmd === "poetry" && !existsSync(join(cwd, ".venv")));
    if (full && installDelayMs) await new Promise((r) => setTimeout(r, installDelayMs));
    if (full && failInstall) { put(join(cwd, cmd === "uv" || cmd === "poetry" ? ".venv/partial" : "node_modules/partial"), "x"); throw Object.assign(new Error("install failed"), { stderr: "ERR_PNPM_FROZEN_LOCKFILE" }); }
    if (cmd === "pnpm") {
      if (args.includes("--offline") && failRepair) {
        // pnpm prints its errors on stdout; execFile's error then carries an empty stderr (#4522).
        throw Object.assign(new Error("Command failed: pnpm install --frozen-lockfile --offline"), { stderr: "", stdout: "Lockfile is up to date\n ERR_PNPM_TEST_REPAIR  some cause\n" });
      }
      if (args.includes("--offline")) {
        // The real repair rewrites its state files in place (#5574); a read-only hardlinked inode fails with EACCES.
        if (rewriteState) for (const f of ["node_modules/.modules.yaml", "node_modules/.pnpm/lock.yaml", "packages/a/node_modules/.modules.yaml"]) if (existsSync(join(cwd, f))) writeFileSync(join(cwd, f), "layoutVersion: 5\nrepaired: true\n");
        return ""; // warm repair pass: nothing else to do
      }
      const lock = readFileSync(join(cwd, "pnpm-lock.yaml"), "utf8");
      put(join(cwd, "node_modules/.pnpm/lodash@4/node_modules/lodash/index.js"), `module.exports = ${JSON.stringify(lock)};\n`);
      symlinkSync(".pnpm/lodash@4/node_modules/lodash", join(cwd, "node_modules/lodash"));
      put(join(cwd, "node_modules/.bin/lodash"), `#!/bin/sh\nexport NODE_PATH="${cwd}/node_modules/.pnpm/node_modules"\nexec node "$basedir/../lodash/cli.js"\n`, 0o755);
      put(join(cwd, "node_modules/.modules.yaml"), "layoutVersion: 5\n");
      put(join(cwd, "node_modules/.pnpm/lock.yaml"), "lockfileVersion: 9\n");
      put(join(cwd, "packages/a/node_modules/.modules.yaml"), "layoutVersion: 5\n");
      mkdirSync(join(cwd, "packages/a/node_modules"), { recursive: true });
      symlinkSync("../../../node_modules/.pnpm/lodash@4/node_modules/lodash", join(cwd, "packages/a/node_modules/lodash"));
      return "";
    }
    if (cmd === "npm") {
      put(join(cwd, "node_modules/left-pad/index.js"), `// ${readFileSync(join(cwd, "package-lock.json"), "utf8").length}\n`);
      put(join(cwd, "node_modules/left-pad/cli.js"), "#!/usr/bin/env node\n", 0o755);
      mkdirSync(join(cwd, "node_modules/.bin"), { recursive: true });
      symlinkSync("../left-pad/cli.js", join(cwd, "node_modules/.bin/left-pad"));
      return "";
    }
    if (cmd === "yarn") {
      put(join(cwd, "node_modules/left-pad/index.js"), `// ${readFileSync(join(cwd, "yarn.lock"), "utf8").length}\n`);
      return "";
    }
    if (cmd === "uv" && args[0] === "venv") { put(join(cwd, ".venv/pyvenv.cfg"), "home = /usr/bin\nrelocatable = true\n"); return ""; }
    if (cmd === "uv" || cmd === "poetry") { venv(cwd, readFileSync(join(cwd, cmd === "uv" ? "uv.lock" : "poetry.lock"), "utf8")); return ""; }
    throw Object.assign(new Error(`spawn ${cmd} ENOENT`), { code: "ENOENT" });
  };
  return { exec, calls, installs: () => calls.filter((c) => c.cmd !== "git" && c.args[0] !== "--version") };
}

/** path -> {ino, content} for every regular file, symlink target for links: a byte- and inode-exact picture of a tree. */
function snapshotOf(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name), r = relative(dir, p);
      if (e.isSymbolicLink()) out[r] = `-> ${readlinkSync(p)}`;
      else if (e.isDirectory()) walk(p);
      else { const s = statSync(p); out[r] = `${s.ino}:${s.mode.toString(8)}:${readFileSync(p, "utf8")}`; }
    }
  };
  walk(dir);
  return out;
}
const snapDirs = (root, eco) => {
  const out = [];
  for (const rk of existsSync(root) ? readdirSync(root) : []) {
    if (rk === "stores") continue;
    for (const n of readdirSync(join(root, rk))) if (new RegExp(`^${eco}-[0-9a-f]{16}$`).test(n)) out.push(join(root, rk, n));
  }
  return out;
};
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
const setup = (eco, o = {}) => {
  const base = scratch(), root = join(base, "cache");
  const f = fakeExec(o);
  const cache = makeDepCache({ root, exec: f.exec, env: {}, pollMs: 5, lockWaitMs: o.lockWaitMs ?? 5000, ...(o.cache ?? {}) });
  const lane = (name, lock) => { const wt = join(base, "wt", name); mkdirSync(wt, { recursive: true }); FIXTURES[eco](wt, lock); return wt; };
  return { base, root, f, cache, lane };
};

describe("depcache (#4220): shared dependency installs keyed by lock hash", () => {
  for (const eco of ["pnpm", "npm", "uv", "poetry"]) {
    it(`${eco}: a miss installs once and publishes; a lane on the same lock hardlinks it and runs no install`, async () => {
      const { root, f, cache, lane } = setup(eco);
      const a = lane("lean-1");
      const [ra] = await cache.prepare({ wt: a, repoKey: "repo-1" });
      assert.equal(ra.status, "miss-installed", JSON.stringify(ra));
      assert.equal(ra.published, true);
      assert.equal(ra.eco, eco);
      assert.equal(ra.dir, ".", "#5447: every result row carries its project dir");
      const [snap] = snapDirs(root, eco);
      assert.ok(snap && existsSync(join(snap, "manifest.json")));
      const fullInstalls = f.installs().length;
      assert.ok(fullInstalls >= 1);

      const b = lane("lean-2");
      const [rb] = await cache.prepare({ wt: b, repoKey: "repo-1" });
      assert.equal(rb.status, "hit", JSON.stringify(rb));
      assert.equal(rb.key, ra.key);
      const after = f.installs().slice(fullInstalls);
      // ≈ 0 install: only the warm repair pass (pnpm --offline / uv sync / poetry install over a complete venv), never a full install.
      for (const c of after) assert.ok(!(c.cmd === "npm" && c.args[0] === "ci") && !(c.cmd === "pnpm" && !c.args.includes("--offline")) && !(c.cmd === "uv" && c.args[0] === "venv"), `full install on a hit: ${c.cmd} ${c.args.join(" ")}`);
      if (eco === "npm") assert.equal(after.length, 0, "npm has no repair pass");

      if (eco === "pnpm" || eco === "npm") {
        const file = eco === "pnpm" ? "node_modules/.pnpm/lodash@4/node_modules/lodash/index.js" : "node_modules/left-pad/index.js";
        assert.equal(statSync(join(b, file)).ino, statSync(join(snap, file)).ino, "node_modules files are hardlinks of the snapshot");
        assert.equal(statSync(join(b, file)).ino, statSync(join(a, file)).ino);
        if (eco === "pnpm") {
          assert.equal(readlinkSync(join(b, "node_modules/lodash")), ".pnpm/lodash@4/node_modules/lodash");
          assert.ok(lstatSync(join(b, "packages/a/node_modules/lodash")).isSymbolicLink(), "workspace member node_modules are materialized too");
          const shim = readFileSync(join(b, "node_modules/.bin/lodash"), "utf8");
          assert.ok(shim.includes(`${b}/node_modules/.pnpm`) && !shim.includes(`${a}/`), ".bin shims point at this lane");
          assert.notEqual(statSync(join(b, "node_modules/.bin/lodash")).ino, statSync(join(snap, "node_modules/.bin/lodash")).ino);
        }
      } else {
        const sp = ".venv/lib/python3.12/site-packages/requests/__init__.py";
        assert.equal(statSync(join(b, sp)).ino, statSync(join(snap, sp)).ino, "venv files are hardlinks of the snapshot");
        assert.equal(readFileSync(join(b, ".venv/bin/pytest"), "utf8").split("\n")[0], `#!${b}/.venv/bin/python`, "console scripts point at this lane's venv");
        assert.ok(readFileSync(join(b, ".venv/bin/activate"), "utf8").includes(`'${b}/.venv'`));
        assert.equal(readlinkSync(join(b, ".venv/bin/python")), "/usr/bin/python3");
        assert.equal(readFileSync(join(b, ".venv/lib/python3.12/site-packages/_proj.pth"), "utf8"), `${b}/src\n`, "the repair pass reinstalls the project for this lane");
        assert.ok(after.length >= 1, "repair pass ran");
      }
    });
  }

  it("REGRESSION: a lane whose lockfile changed gets its own install and never corrupts the shared snapshot", async () => {
    for (const eco of ["pnpm", "uv"]) {
      const { root, f, cache, lane } = setup(eco);
      const a = lane("lean-1");
      const [ra] = await cache.prepare({ wt: a, repoKey: "r" });
      const b = lane("lean-2");
      assert.equal((await cache.prepare({ wt: b, repoKey: "r" }))[0].status, "hit");
      const [snapA] = snapDirs(root, eco);
      const before = snapshotOf(snapA);

      const n = f.installs().length;
      const c = lane("lean-3", eco === "pnpm" ? "lockfileVersion: 9\nlodash: 4.17.22\n" : 'version = 1\n[[package]]\nname = "requests"\nversion = "2.33.0"\n');
      const [rc] = await cache.prepare({ wt: c, repoKey: "r" });
      assert.equal(rc.status, "miss-installed", JSON.stringify(rc));
      assert.notEqual(rc.key, ra.key, "a changed lockfile is a different key");
      assert.ok(f.installs().slice(n).some((x) => (x.cmd === "pnpm" && !x.args.includes("--offline")) || (x.cmd === "uv" && x.args[0] === "venv")), "own full install");
      assert.equal(snapDirs(root, eco).length, 2);

      // A lane writing in place into a linked file fails instead of changing the shared inode.
      const linked = eco === "pnpm" ? join(b, "node_modules/.pnpm/lodash@4/node_modules/lodash/index.js") : join(b, ".venv/lib/python3.12/site-packages/requests/__init__.py");
      if (!isRoot) assert.throws(() => writeFileSync(linked, "corrupted"), (e) => e.code === "EACCES");
      // Package-manager style replacement and deleting a lane's tree only unlink that lane's links.
      replace(linked, "lane B's own copy");
      rmSync(join(b, eco === "pnpm" ? "node_modules" : ".venv"), { recursive: true, force: true });
      rmSync(join(a, eco === "pnpm" ? "node_modules" : ".venv"), { recursive: true, force: true });
      assert.deepEqual(snapshotOf(snapA), before, "snapshot A is byte- and inode-identical");

      const d = lane("lean-4");
      assert.equal((await cache.prepare({ wt: d, repoKey: "r" }))[0].status, "hit", "the original lock still hits");
    }
  });

  it("concurrent lanes on one key: one install, one snapshot, no tmp left; a dead holder's lock is taken over", async () => {
    const { root, f, cache, lane } = setup("npm", { installDelayMs: 60 });
    const lanes = ["l1", "l2", "l3"].map((n) => lane(n));
    const rs = (await Promise.all(lanes.map((wt) => cache.prepare({ wt, repoKey: "r" })))).map((x) => x[0]);
    assert.equal(f.calls.filter((c) => c.cmd === "npm" && c.args[0] === "ci").length, 1);
    assert.deepEqual(rs.map((r) => r.status).sort(), ["hit", "hit", "miss-installed"]);
    for (const wt of lanes) assert.ok(existsSync(join(wt, "node_modules/left-pad/index.js")));
    const names = readdirSync(join(root, "r"));
    assert.equal(names.filter((n) => /^npm-[0-9a-f]{16}$/.test(n)).length, 1);
    assert.equal(names.filter((n) => /\.tmp-|\.lock$/.test(n)).length, 0, names.join(","));

    const s2 = setup("npm", { cache: { alive: () => false } });
    const wt = s2.lane("x");
    const key = (await makeDepCache({ root: join(s2.base, "probe"), exec: s2.f.exec, env: {} }).prepare({ wt: s2.lane("probe"), repoKey: "r" }))[0].key;
    put(join(s2.root, "r", `npm-${key}.lock`), JSON.stringify({ host: (await import("node:os")).hostname(), pid: 999999, created: Date.now() }));
    const [r] = await s2.cache.prepare({ wt, repoKey: "r" });
    assert.equal(r.status, "miss-installed");
    assert.equal(r.published, true, "the stale lock was replaced");
  });

  it("#5574 state files the repair rewrites in place are writable copies; the snapshot and package files stay read-only", async () => {
    const s = setup("pnpm");
    const f2 = fakeExec({ rewriteState: true });
    const cache = makeDepCache({ root: s.root, exec: f2.exec, env: {}, pollMs: 5 });
    const [ra] = await cache.prepare({ wt: s.lane("a"), repoKey: "r" });
    assert.equal(ra.status, "miss-installed", ra.reason);
    const [snap] = snapDirs(s.root, "pnpm");
    const before = snapshotOf(snap);
    const wt = s.lane("b");
    const [rb] = await cache.prepare({ wt, repoKey: "r" });
    assert.equal(rb.status, "hit", rb.reason);
    for (const f of ["node_modules/.modules.yaml", "node_modules/.pnpm/lock.yaml", "packages/a/node_modules/.modules.yaml"]) {
      assert.match(readFileSync(join(wt, f), "utf8"), /repaired: true/, f);
      assert.notEqual(statSync(join(wt, f)).ino, statSync(join(snap, f)).ino, `${f} is a copy, not the snapshot inode`);
    }
    const after = snapshotOf(snap);
    delete before["last-used"]; delete after["last-used"];
    assert.deepEqual(after, before, "the snapshot is untouched");
    const pkg = join(wt, "node_modules/.pnpm/lodash@4/node_modules/lodash/index.js");
    assert.equal(statSync(pkg).ino, statSync(join(snap, "node_modules/.pnpm/lodash@4/node_modules/lodash/index.js")).ino, "package files stay hardlinks");
  });

  it("#4522 a snapshot whose repair fails falls back to a fresh install outside the lock, keeps the snapshot and records pnpm's stdout error", async () => {
    const s = setup("pnpm");
    const [ra] = await s.cache.prepare({ wt: s.lane("a"), repoKey: "r" });
    assert.equal(ra.status, "miss-installed", ra.reason);
    const [snap] = snapDirs(s.root, "pnpm");
    const before = snapshotOf(snap);
    const broken = makeDepCache({ root: s.root, exec: fakeExec({ failRepair: true }).exec, env: {}, pollMs: 5 });
    const wt = s.lane("b");
    const [rb] = await broken.prepare({ wt, repoKey: "r" });
    assert.equal(rb.status, "materialize-fallback", rb.reason);
    assert.equal(rb.published, false);
    assert.match(rb.reason, /^materialize failed: ERR_PNPM_TEST_REPAIR {2}some cause/);
    assert.ok(existsSync(join(wt, "node_modules/lodash/index.js")), "the lane has node_modules");
    const after = snapshotOf(snap);
    delete before["last-used"]; delete after["last-used"];
    assert.deepEqual(after, before, "the snapshot is untouched");
    assert.deepEqual(readdirSync(join(s.root, "r")).filter((n) => !/^pnpm-[0-9a-f]{16}$/.test(n)), [], "no lock or tmp left");

    const both = makeDepCache({ root: s.root, exec: fakeExec({ failRepair: true, failInstall: true }).exec, env: {}, pollMs: 5 });
    const wt2 = s.lane("c");
    const [rc] = await both.prepare({ wt: wt2, repoKey: "r" });
    assert.equal(rc.status, "failed");
    assert.match(rc.reason, /^materialize failed: ERR_PNPM_TEST_REPAIR.*; install failed: ERR_PNPM_FROZEN_LOCKFILE/);
    assert.ok(!existsSync(join(wt2, "node_modules")), "no partial tree");
  });

  it("#4522 a failed pnpm install records the ERR_PNPM line it printed on stdout", async () => {
    const s = setup("pnpm");
    const exec = async (cmd, args, o) => {
      if (cmd === "pnpm" && !args.includes("--offline")) throw Object.assign(new Error("Command failed: pnpm install --frozen-lockfile"), { stderr: "", stdout: "Progress: resolved 1\n ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with frozen-lockfile\n\nNote that in CI environments this setting is true by default.\nA\nB\nC\n" });
      return s.f.exec(cmd, args, o);
    };
    const [r] = await makeDepCache({ root: s.root, exec, env: {} }).prepare({ wt: s.lane("x"), repoKey: "r" });
    assert.equal(r.status, "failed");
    assert.match(r.reason, /^install failed: ERR_PNPM_OUTDATED_LOCKFILE {2}Cannot install with frozen-lockfile A B C$/);
  });

  it("a failed install, a missing tool or another filesystem leaves no snapshot and no partial tree", async () => {
    const s = setup("pnpm", { failInstall: true });
    const wt = s.lane("x");
    const [r] = await s.cache.prepare({ wt, repoKey: "r" });
    assert.equal(r.status, "failed");
    assert.match(r.reason, /install failed/);
    assert.ok(!existsSync(join(wt, "node_modules")));
    assert.equal(snapDirs(s.root, "pnpm").length, 0);

    const s4x = setup("npm");
    const noLink = makeDepCache({ root: s4x.root, exec: s4x.f.exec, env: {}, fs: { ...fs, linkSync: () => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); } } });
    const [rx] = await noLink.prepare({ wt: s4x.lane("y"), repoKey: "r" });
    assert.equal(rx.status, "miss-installed");
    assert.equal(rx.published, false);
    assert.equal(snapDirs(s4x.root, "npm").length, 0);

    const s4 = setup("npm");
    const c4 = makeDepCache({ root: s4.root, exec: async (cmd, args) => { if (cmd === "git" || args[0] === "--version") return s4.f.exec(cmd, args, { cwd: s4.base }); throw Object.assign(new Error("spawn npm ENOENT"), { code: "ENOENT" }); }, env: {} });
    const [r4] = await c4.prepare({ wt: s4.lane("v"), repoKey: "r" });
    assert.equal(r4.status, "failed");
    assert.match(r4.reason, /tool not found/);
  });

  it("with the cache on another filesystem (EXDEV) a second lane with the same lock hash copies the snapshot: deps hit, no install (#4909)", async () => {
    const s = setup("npm");
    const exdev = { ...fs, linkSync: () => { throw Object.assign(new Error("EXDEV: cross-device link"), { code: "EXDEV" }); } };
    const c = makeDepCache({ root: s.root, exec: s.f.exec, env: {}, fs: exdev });
    const [r1] = await c.prepare({ wt: s.lane("a"), repoKey: "r" });
    assert.equal(r1.status, "miss-installed");
    assert.equal(r1.published, true, "published by copy");
    const installs = () => s.f.calls.filter((x) => x.cmd !== "git" && x.args[0] !== "--version").length;
    const before = installs();
    const wt2 = s.lane("b");
    const [r2] = await c.prepare({ wt: wt2, repoKey: "r" });
    assert.equal(r2.status, "hit");
    assert.equal(installs(), before, "no install on the second lane");
    assert.ok(existsSync(join(wt2, "node_modules/left-pad/index.js")));
  });

  it("no lockfile, yarn Plug'n'Play, an existing node_modules and FORGE_DEPCACHE=0 are skipped untouched", async () => {
    const s = setup("npm");
    const empty = join(s.base, "empty"); mkdirSync(empty);
    assert.deepEqual((await s.cache.prepare({ wt: empty, repoKey: "r" })).map((r) => [r.status, r.reason]), [["skipped", "no lockfile"]]);
    const y = join(s.base, "yarn"); put(join(y, "package.json"), "{}"); put(join(y, "yarn.lock"), "# yarn"); put(join(y, ".yarnrc.yml"), "yarnPath: x\n");
    assert.equal((await s.cache.prepare({ wt: y, repoKey: "r" }))[0].status, "skipped");
    const pre = s.lane("pre"); put(join(pre, "node_modules/keep.js"), "mine"); put(join(pre, "node_modules/.modules.yaml"), "layoutVersion: 5\n"); // a finished install (#5590)
    const [r] = await s.cache.prepare({ wt: pre, repoKey: "r" });
    assert.equal(r.status, "skipped");
    assert.equal(readFileSync(join(pre, "node_modules/keep.js"), "utf8"), "mine");
    const off = makeDepCache({ root: s.root, exec: s.f.exec, env: { FORGE_DEPCACHE: "0" } });
    assert.equal((await off.prepare({ wt: s.lane("off"), repoKey: "r" }))[0].status, "skipped");
    assert.deepEqual(off.env(), {});
    assert.equal(s.f.installs().length, 0);
    const e = s.cache.env();
    for (const k of ["npm_config_store_dir", "npm_config_cache", "UV_CACHE_DIR", "POETRY_CACHE_DIR", "PIP_CACHE_DIR"]) assert.ok(e[k].startsWith(join(s.root, "stores")), k);
  });

  it("prune removes unused unlocked snapshots, dead publishers' tmp dirs and dead locks; keeps fresh or locked ones", async () => {
    let clock = Date.now();
    const s = setup("npm", { cache: { now: () => clock } });
    await s.cache.prepare({ wt: s.lane("a"), repoKey: "r" });
    await s.cache.prepare({ wt: s.lane("b", '{"lockfileVersion":3,"other":1}'), repoKey: "r" });
    const [old, fresh] = snapDirs(s.root, "npm");
    clock += 8 * 24 * 3600 * 1000;
    writeFileSync(join(fresh, "last-used"), String(clock));
    put(`${old}.tmp-999999`, "x");
    const alive = (pid) => pid === process.pid;
    const pruner = makeDepCache({ root: s.root, exec: s.f.exec, env: {}, now: () => clock, alive });
    writeFileSync(`${fresh}.lock`, JSON.stringify({ host: (await import("node:os")).hostname(), pid: process.pid, created: clock }));
    const removed = await pruner.prune();
    assert.ok(!existsSync(old), "old snapshot removed (read-only files and all)");
    assert.ok(existsSync(fresh), "recently used snapshot kept");
    assert.ok(!existsSync(`${old}.tmp-999999`));
    assert.equal(removed.length, 2);
    // A locked old snapshot is kept: someone is materializing or publishing it.
    clock += 8 * 24 * 3600 * 1000;
    writeFileSync(`${fresh}.lock`, JSON.stringify({ host: (await import("node:os")).hostname(), pid: process.pid, created: clock }));
    assert.deepEqual(await pruner.prune(), []);
    assert.ok(existsSync(fresh));
    rmSync(`${fresh}.lock`);
    assert.equal((await pruner.prune()).length, 1);
    assert.ok(!existsSync(fresh));
  });
});

describe("depcache (#4347): installs and repairs run with the lane toolchain env", () => {
  const PMS = new Set(["pnpm", "pnpx", "yarn", "npm", "npx"]);
  /** A host with no global package manager: pm commands resolve only when PATH starts with the toolchain shim dir. */
  const shimOnlyExec = (f, binDir) => {
    const seen = [];
    const exec = async (cmd, args, o = {}) => {
      if (PMS.has(cmd)) {
        seen.push({ cmd, args: [...args], env: o.env });
        if (!String(o.env?.PATH ?? "").startsWith(binDir)) throw Object.assign(new Error(`spawn ${cmd} ENOENT`), { code: "ENOENT" });
      }
      return f.exec(cmd, args, o);
    };
    return { exec, seen };
  };
  /** The real toolchain step: corepack on the host PATH, no global pm; shims recorded, not written. */
  const laneToolchain = async (wt, binDir) => {
    const tc = await prepareToolchain({ dir: wt, binDir, basePath: "/host/bin", find: (n) => (n === "corepack" ? "/host/bin/corepack" : null),
      writeShim: async () => {}, mkdirp: async () => {}, hostNode: () => "v22.1.0" });
    assert.ok(tc.env, "a packageManager pin yields a toolchain env");
    return tc.env;
  };

  it("#4347 a packageManager-pinned pnpm repo with no host pnpm installs and repairs through the lane toolchain env", async () => {
    const base = scratch(), root = join(base, "cache"), binDir = join(base, "toolchain", "bin");
    const f = fakeExec(), x = shimOnlyExec(f, binDir);
    const cache = makeDepCache({ root, exec: x.exec, env: {}, pollMs: 5 });
    const lane = (name) => { const wt = join(base, "wt", name); FIXTURES.pnpm(wt); put(join(wt, "package.json"), '{"name":"web","private":true,"packageManager":"pnpm@9.12.0"}'); return wt; };
    const a = lane("a");
    const env = await laneToolchain(a, binDir);
    const [r1] = await cache.prepare({ wt: a, repoKey: "r", env });
    assert.equal(r1.status, "miss-installed", r1.reason);
    assert.ok(existsSync(join(a, "node_modules/lodash/index.js")));
    const [r2] = await cache.prepare({ wt: lane("b"), repoKey: "r", env });
    assert.equal(r2.status, "hit", r2.reason);
    assert.deepEqual(x.seen.map((c) => [c.cmd, c.args.includes("--offline")]), [["pnpm", false], ["pnpm", true]], "install then repair");
    for (const c of x.seen) {
      assert.ok(c.env.PATH.startsWith(`${binDir}:`), "the shim dir leads PATH");
      assert.equal(c.env.COREPACK_ENABLE_DOWNLOAD_PROMPT, "0");
      assert.equal(c.env.npm_config_store_dir, join(root, "stores", "pnpm-store"), "the store env stays");
    }
    // Without the toolchain env (the toolchain step failed or wrote no shim) it is the host PATH, as before.
    const [r3] = await makeDepCache({ root: join(base, "cache2"), exec: x.exec, env: {} }).prepare({ wt: lane("c"), repoKey: "r" });
    assert.equal(r3.status, "failed");
    assert.match(r3.reason, /tool not found: spawn pnpm ENOENT/);
  });

  it("#4347 a pinned yarn (node-modules linker) repo installs through the shim env", async () => {
    const base = scratch(), binDir = join(base, "toolchain", "bin");
    const x = shimOnlyExec(fakeExec(), binDir);
    const wt = join(base, "wt", "y");
    put(join(wt, "package.json"), '{"name":"app","packageManager":"yarn@4.5.0"}');
    put(join(wt, "yarn.lock"), "__metadata:\n  version: 8\n");
    put(join(wt, ".yarnrc.yml"), "nodeLinker: node-modules\n");
    const env = await laneToolchain(wt, binDir);
    const [r] = await makeDepCache({ root: join(base, "cache"), exec: x.exec, env: {} }).prepare({ wt, repoKey: "r", env });
    assert.equal(r.status, "miss-installed", r.reason);
    assert.deepEqual(x.seen.map((c) => [c.cmd, c.args]), [["yarn", ["install", "--immutable"]]]);
    assert.ok(x.seen[0].env.PATH.startsWith(`${binDir}:`));
  });

  it("#4347 a plain npm repo without pins passes exactly the store env, as before; store keys win over the lane env", async () => {
    const s = setup("npm");
    const [r] = await s.cache.prepare({ wt: s.lane("plain"), repoKey: "r" });
    assert.equal(r.status, "miss-installed", r.reason);
    const inst = s.f.calls.filter((c) => c.cmd === "npm");
    assert.equal(inst.length, 1);
    const seen = [];
    const cache = makeDepCache({ root: join(s.base, "cache2"), exec: async (cmd, args, o = {}) => { if (cmd === "npm") seen.push(o); return s.f.exec(cmd, args, o); }, env: {} });
    await cache.prepare({ wt: s.lane("plain2"), repoKey: "r" });
    assert.deepEqual(seen[0].env, cache.env(), "no lane env: only the store env");
    await cache.prepare({ wt: s.lane("pinned"), repoKey: "r2", env: { PATH: "/shim:/host", npm_config_cache: "/lane/should-not-win" } });
    assert.equal(seen[1].env.PATH, "/shim:/host");
    assert.equal(seen[1].env.npm_config_cache, cache.env().npm_config_cache);
  });
});

describe("depcache (#5331): per-service Python lockfiles", () => {
  for (const eco of ["poetry", "uv"]) {
    it(`services/<name>/${eco === "uv" ? "uv" : "poetry"}.lock is prepared in its own dir, never "skipped: no lockfile"`, async () => {
      const { cache, lane, base } = setup(eco);
      const wt = join(base, "wt", "svc");
      mkdirSync(wt, { recursive: true });
      FIXTURES[eco](join(wt, "services/api"));
      const res = await cache.prepare({ wt, repoKey: "repo-svc" });
      assert.equal(res.length, 1, JSON.stringify(res));
      assert.notEqual(res[0].reason, "no lockfile");
      assert.equal(res[0].eco, eco);
      assert.equal(res[0].dir, "services/api");
      assert.ok(["miss-installed", "hit"].includes(res[0].status), JSON.stringify(res[0]));
      assert.ok(existsSync(join(wt, "services/api/.venv")));
      void lane;
    });
  }
  it("a repo with no lockfile anywhere is still skipped", async () => {
    const { cache, base } = setup("poetry");
    const wt = join(base, "wt", "none");
    mkdirSync(join(wt, "services/api"), { recursive: true });
    const [r] = await cache.prepare({ wt, repoKey: "repo-none" });
    assert.equal(r.reason, "no lockfile");
  });
});

describe("depcache (#5423): nested JS lockfiles", () => {
  it("web/package-lock.json is prepared in web/ next to a root without a lockfile", async () => {
    const { cache, base } = setup("npm");
    const wt = join(base, "wt", "web");
    mkdirSync(wt, { recursive: true });
    FIXTURES.npm(join(wt, "web"));
    const res = await cache.prepare({ wt, repoKey: "repo-web" });
    assert.equal(res.length, 1, JSON.stringify(res));
    assert.equal(res[0].eco, "npm");
    assert.equal(res[0].dir, "web");
    assert.ok(["miss-installed", "hit"].includes(res[0].status), JSON.stringify(res[0]));
  });
  it("a web/ without its own package.json is not prepared", async () => {
    const { cache, base } = setup("npm");
    const wt = join(base, "wt", "web2");
    put(join(wt, "web/package-lock.json"), "{}");
    const [r] = await cache.prepare({ wt, repoKey: "repo-web2" });
    assert.equal(r.reason, "no lockfile");
  });
});

describe("depcache (#5590): incomplete installs are repaired, Python follows the project's range", () => {
  it("a truncated node_modules is rebuilt; a complete one is still skipped", async () => {
    const { cache, base, f } = setup("pnpm");
    const wt = join(base, "wt", "trunc");
    mkdirSync(wt, { recursive: true });
    FIXTURES.pnpm(wt);
    put(join(wt, "package.json"), '{"name":"web","devDependencies":{"vitest":"1"}}');
    put(join(wt, "node_modules/.modules.yaml"), "layoutVersion: 5\n"); // marker but vitest never landed
    const [r] = await cache.prepare({ wt, repoKey: "repo-trunc" });
    assert.notEqual(r.status, "skipped", JSON.stringify(r));
    assert.match(r.reason ?? "", /repaired incomplete node_modules/);
    assert.ok(f.installs().length > 0, "a repair pass or install ran");
    assert.ok(existsSync(join(wt, "node_modules/lodash")), "tree rebuilt");
    put(join(wt, "node_modules/vitest/package.json"), "{}");
    const calls = f.installs().length;
    const [r2] = await cache.prepare({ wt, repoKey: "repo-trunc" });
    assert.equal(r2.status, "skipped", JSON.stringify(r2));
    assert.equal(f.installs().length, calls, "a complete tree runs nothing");
  });
  it("a venv with a dangling python is rebuilt", async () => {
    const { cache, base } = setup("poetry");
    const wt = join(base, "wt", "venv");
    mkdirSync(wt, { recursive: true });
    FIXTURES.poetry(wt);
    put(join(wt, ".venv/pyvenv.cfg"), "home = /gone\n");
    mkdirSync(join(wt, ".venv/bin"), { recursive: true });
    symlinkSync("/nonexistent/python3", join(wt, ".venv/bin/python"));
    const [r] = await cache.prepare({ wt, repoKey: "repo-venv" });
    assert.notEqual(r.status, "skipped", JSON.stringify(r));
    assert.ok(existsSync(join(wt, ".venv/bin/python")));
  });
  it("poetry uses the pythonX.Y that satisfies the range, before install, and the key follows it", async () => {
    const pythons = { python3: "3.9.18", "python3.12": "3.12.3" };
    const a = setup("poetry", { pythons }), b = setup("poetry", { pythons: { python3: "3.9.18", "python3.11": "3.11.8" } });
    const res = [];
    for (const s of [a, b]) {
      const wt = s.lane("x");
      put(join(wt, "pyproject.toml"), '[tool.poetry.dependencies]\npython = "^3.11"\n');
      res.push((await s.cache.prepare({ wt, repoKey: "repo-py" }))[0]);
    }
    const cmds = a.f.installs().map((c) => `${c.cmd} ${c.args.join(" ")}`);
    assert.deepEqual(cmds.slice(0, 2), ["poetry env use python3.12", "poetry install --sync"]);
    assert.notEqual(res[0].key, res[1].key, "the chosen interpreter is part of the key");
  });
  it("a default python3 inside the range, or no declared range, changes nothing", async () => {
    const { cache, lane, f } = setup("poetry", { pythons: { python3: "3.12.3" } });
    const wt = lane("in");
    put(join(wt, "pyproject.toml"), '[project]\nrequires-python = ">=3.11,<3.13"\n');
    await cache.prepare({ wt, repoKey: "repo-in" });
    assert.ok(!f.calls.some((c) => c.args[0] === "env"));
  });
});

describe("depcache (#5592 3c): poetry --no-root fallback", () => {
  it("a poetry install that cannot install the root package is retried with --no-root", async () => {
    const f = fakeExec();
    const tried = [];
    const exec = async (cmd, args, o) => {
      if (cmd === "poetry" && args[0] === "install") {
        tried.push(args.join(" "));
        if (!args.includes("--no-root")) throw Object.assign(new Error("failed"), { stderr: "Error: The current project could not be installed: No file/folder found for package proj\nIf you do not want to install the current project use --no-root." });
      }
      return f.exec(cmd, args, o);
    };
    const base = scratch(), wt = join(base, "wt"); mkdirSync(wt, { recursive: true }); FIXTURES.poetry(wt);
    const cache = makeDepCache({ root: join(base, "cache"), exec, env: {}, pollMs: 5 });
    const [r] = await cache.prepare({ wt, repoKey: "repo-noroot" });
    assert.equal(r.status, "miss-installed", JSON.stringify(r));
    assert.deepEqual(tried, ["install --sync", "install --sync --no-root"]);
  });
  it("an unrelated poetry failure is not retried", async () => {
    const tried = [];
    const exec = async (cmd, args) => {
      if (cmd === "poetry" && args[0] === "install") { tried.push(args.join(" ")); throw Object.assign(new Error("failed"), { stderr: "SolverProblemError: no matching version" }); }
      if (args[0] === "--version") return "Python 3.12.3\n";
      return "";
    };
    const base = scratch(), wt = join(base, "wt"); mkdirSync(wt, { recursive: true }); FIXTURES.poetry(wt);
    const [r] = await makeDepCache({ root: join(base, "cache"), exec, env: {}, pollMs: 5 }).prepare({ wt, repoKey: "repo-noroot2" });
    assert.equal(r.status, "failed");
    assert.deepEqual(tried, ["install --sync"]);
  });
});

describe("depcache (#5651): no silent fallback to an out-of-range default python", () => {
  const FINALIZE = "AttributeError: module 'packaging' has no attribute '_finalize_license_expression'";
  /** poetry/uv installs that die the way the 3.14 host toolchain did, so an install attempted under the default python is visible. */
  const hostExec = (pythons, tried) => {
    const f = fakeExec({ pythons });
    return { f, exec: async (cmd, args, o) => {
      if ((cmd === "poetry" && args[0] === "install") || (cmd === "uv" && args[0] === "sync")) { tried.push(`${cmd} ${args.join(" ")}`); throw Object.assign(new Error("failed"), { stderr: FINALIZE }); }
      return f.exec(cmd, args, o);
    } };
  };
  const project = (eco, range) => { const base = scratch(), wt = join(base, "wt"); mkdirSync(wt, { recursive: true }); FIXTURES[eco](wt); put(join(wt, "pyproject.toml"), eco === "poetry" ? `[tool.poetry.dependencies]\npython = "${range}"\n` : `[project]\nrequires-python = "${range}"\n`); return { base, wt }; };

  it("#5651 poetry project with host python outside the range and no in-range interpreter stops with env.tool_missing", async () => {
    const tried = [];
    const { exec, f } = hostExec({ python3: "3.14.0" }, tried);
    const { base, wt } = project("poetry", "~3.11");
    const [r] = await makeDepCache({ root: join(base, "cache"), exec, env: {}, pollMs: 5 }).prepare({ wt, repoKey: "repo-5651" });
    assert.equal(r.status, "failed", JSON.stringify(r));
    assert.equal(r.code, "env.tool_missing");
    assert.match(r.reason, /~3\.11/, "names the declared range");
    assert.match(r.reason, /python3 \(Python 3\.14\.0\)/, "names the interpreters probed");
    assert.match(r.reason, /uv python install/, "says how to provide one");
    assert.deepEqual(tried, [], "the resolver never ran under the default interpreter");
    assert.ok(!f.calls.some((c) => c.cmd === "poetry"), "no poetry call at all");
  });
  it("#5651 uv project with no in-range interpreter stops the same way", async () => {
    const tried = [];
    const { exec, f } = hostExec({ python3: "3.14.0" }, tried);
    const { base, wt } = project("uv", ">=3.10,<3.12");
    const [r] = await makeDepCache({ root: join(base, "cache"), exec, env: {}, pollMs: 5 }).prepare({ wt, repoKey: "repo-5651uv" });
    assert.equal(r.code, "env.tool_missing", JSON.stringify(r));
    assert.ok(!f.calls.some((c) => c.cmd === "uv" && c.args[0] !== "python"), "no uv venv/sync call");
  });
  it("#5651 an in-range interpreter is handed to poetry env use and to uv venv --python", async () => {
    for (const [eco, range, want] of [["poetry", "~3.11", "python3.11 -m poetry env use python3.11"], ["uv", ">=3.10,<3.12", "uv venv --relocatable --python python3.11 .venv"]]) {
      const f = fakeExec({ pythons: { python3: "3.14.0", "python3.11": "3.11.8" } });
      const { base, wt } = project(eco, range);
      const [r] = await makeDepCache({ root: join(base, "cache"), exec: f.exec, env: {}, pollMs: 5 }).prepare({ wt, repoKey: `repo-5651-${eco}` });
      assert.notEqual(r.status, "failed", JSON.stringify(r));
      assert.equal(f.installs().map((c) => `${c.via ? `${c.via} -m ` : ""}${c.cmd} ${c.args.join(" ")}`)[0], want);
    }
  });
  it("#5651 key differs by interpreter version for the same lockfile", async () => {
    const keys = [];
    for (const v of ["3.11.8", "3.11.9"]) {
      const f = fakeExec({ pythons: { python3: "3.14.0", "python3.11": v } });
      const { base, wt } = project("poetry", "~3.11");
      keys.push((await makeDepCache({ root: join(base, "cache"), exec: f.exec, env: {}, pollMs: 5 }).prepare({ wt, repoKey: "repo-5651k" }))[0].key);
    }
    assert.notEqual(keys[0], keys[1]);
  });
  it("#5651 every prepare call (launch, re-place, recovery) probes the interpreter through the same path", async () => {
    const tried = [];
    const { exec, f } = hostExec({ python3: "3.14.0" }, tried);
    const { base, wt } = project("poetry", "~3.11");
    const cache = makeDepCache({ root: join(base, "cache"), exec, env: {}, pollMs: 5 });
    for (const n of [1, 2, 3]) await cache.prepare({ wt, repoKey: "repo-5651e" });
    assert.equal(f.calls.filter((c) => c.cmd === "python3" && c.args[0] === "--version").length, 3, "each entry reaches pythonFor");
  });
  it("#5651 poetry runs under the in-range interpreter, never bare under the host default python", async () => {
    const f = fakeExec({ pythons: { python3: "3.14.0", "python3.11": "3.11.8" } });
    const exec = async (cmd, args, o) => {
      if (cmd === "poetry" && args[0] !== "env") throw Object.assign(new Error("failed"), { stderr: FINALIZE }); // bare poetry = host python 3.14
      return f.exec(cmd, args, o);
    };
    const { base, wt } = project("poetry", "~3.11");
    const [r] = await makeDepCache({ root: join(base, "cache"), exec, env: {}, pollMs: 5 }).prepare({ wt, repoKey: "repo-5651p" });
    assert.notEqual(r.status, "failed", JSON.stringify(r));
    const pc = f.calls.filter((c) => c.cmd === "poetry");
    assert.ok(pc.length >= 2 && pc.every((c) => c.via === "python3.11"), JSON.stringify(pc));
  });
  it("#5651 poetry missing from the in-range interpreter is env.tool_missing", async () => {
    const f = fakeExec({ pythons: { python3: "3.14.0", "python3.11": "3.11.8" } });
    const exec = async (cmd, args, o) => {
      if (cmd === "python3.11" && args[1] === "poetry") throw Object.assign(new Error("No module named poetry"), { code: 1 });
      return f.exec(cmd, args, o);
    };
    const { base, wt } = project("poetry", "~3.11");
    const [r] = await makeDepCache({ root: join(base, "cache"), exec, env: {}, pollMs: 5 }).prepare({ wt, repoKey: "repo-5651m" });
    assert.equal(r.code, "env.tool_missing", JSON.stringify(r));
    assert.match(r.reason, /python3\.11 -m pip install poetry/);
    assert.ok(!f.calls.some((c) => c.cmd === "poetry"));
  });
  it("#5651 --no-root retry works through the wrapped poetry", async () => {
    const f = fakeExec({ pythons: { python3: "3.14.0", "python3.11": "3.11.8" } });
    let first = true;
    const exec = async (cmd, args, o) => {
      if (cmd === "python3.11" && args[1] === "poetry" && args[2] === "install" && !args.includes("--no-root") && first) { first = false; throw Object.assign(new Error("failed"), { stderr: "No file/folder found for package" }); }
      return f.exec(cmd, args, o);
    };
    const { base, wt } = project("poetry", "~3.11");
    const [r] = await makeDepCache({ root: join(base, "cache"), exec, env: {}, pollMs: 5 }).prepare({ wt, repoKey: "repo-5651n" });
    assert.notEqual(r.status, "failed", JSON.stringify(r));
    assert.match(r.reason ?? "", /--no-root/);
  });
});

describe("depcache (#5731): the repo's python pin beats an in-range default python3", () => {
  const project = (hint) => { const base = scratch(), wt = join(base, "wt"); mkdirSync(wt, { recursive: true }); FIXTURES.poetry(wt); put(join(wt, "pyproject.toml"), '[tool.poetry.dependencies]\npython = "^3.11"\n'); if (hint) put(join(wt, ".python-version"), `${hint}\n`); return { base, wt }; };
  const run = async (f, wt, base, key) => (await makeDepCache({ root: join(base, "cache"), exec: f.exec, env: {}, pollMs: 5 }).prepare({ wt, repoKey: key }))[0];
  const viaOf = (f) => f.calls.filter((c) => c.cmd === "poetry").map((c) => c.via);
  it("#5731 .python-version 3.11 is used although python3 is 3.14 and in range", async () => {
    const f = fakeExec({ pythons: { python3: "3.14.0", "python3.11": "3.11.8" } });
    const { base, wt } = project("3.11");
    const r = await run(f, wt, base, "repo-5731a");
    assert.notEqual(r.status, "failed", JSON.stringify(r));
    assert.ok(viaOf(f).length >= 2 && viaOf(f).every((v) => v === "python3.11"), JSON.stringify(viaOf(f)));
  });
  it("#5731 the CI python-version is the hint when there is no .python-version", async () => {
    const f = fakeExec({ pythons: { python3: "3.14.0", "python3.12": "3.12.3" } });
    const { base, wt } = project(null);
    put(join(wt, ".github/workflows/ci.yml"), 'jobs:\n  t:\n    steps:\n      - uses: actions/setup-python@v5\n        with:\n          python-version: "3.12"\n');
    const r = await run(f, wt, base, "repo-5731b");
    assert.notEqual(r.status, "failed", JSON.stringify(r));
    assert.ok(viaOf(f).length >= 2 && viaOf(f).every((v) => v === "python3.12"), JSON.stringify(viaOf(f)));
  });
  it("#5731 a hinted minor that is not installed is provisioned with uv python install", async () => {
    const f = fakeExec({ pythons: { python3: "3.14.0", "python3.11": "3.11.8" } });
    let installed = false;
    const exec = async (cmd, args, o) => {
      if (cmd === "python3.11" && args[0] === "--version" && !installed) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      if (cmd === "uv" && args[0] === "python" && args[1] === "install") { installed = true; return ""; }
      if (cmd === "uv" && args[0] === "python" && args[1] === "find") { if (!installed) throw new Error("none"); return "python3.11\n"; }
      return f.exec(cmd, args, o);
    };
    const { base, wt } = project("3.11");
    const [r] = await makeDepCache({ root: join(base, "cache"), exec, env: {}, pollMs: 5 }).prepare({ wt, repoKey: "repo-5731c" });
    assert.ok(installed, "uv python install ran");
    assert.notEqual(r.status, "failed", JSON.stringify(r));
  });
  it("#5731 an unavailable hint falls back to the in-range default", async () => {
    const f = fakeExec({ pythons: { python3: "3.12.3" } });
    const { base, wt } = project("3.11");
    const r = await run(f, wt, base, "repo-5731d");
    assert.notEqual(r.status, "failed", JSON.stringify(r));
  });
});

describe("depcache (#5731): hint without a range, and retry under the next interpreter", () => {
  const project = (range, hint) => { const base = scratch(), wt = join(base, "wt"); mkdirSync(wt, { recursive: true }); FIXTURES.poetry(wt); if (range) put(join(wt, "pyproject.toml"), `[tool.poetry.dependencies]\npython = "${range}"\n`); if (hint) put(join(wt, ".python-version"), `${hint}\n`); return { base, wt }; };
  const BUILD = { stderr: "build requirements are incompatible with your operating system or Python version" };
  const wrap = (f, failMinors) => async (cmd, args, o) => {
    const under = cmd === "poetry" ? "python3" : cmd, rest = cmd === "poetry" ? args : args.slice(2);
    if (failMinors.includes(under) && rest[0] === "install" && !args.includes("--no-root")) throw Object.assign(new Error("install failed"), BUILD);
    return f.exec(cmd, args, o);
  };
  it("#5731 the pin is used when pyproject declares no python range", async () => {
    const f = fakeExec({ pythons: { python3: "3.14.0", "python3.11": "3.11.8" } });
    const { base, wt } = project(null, "3.11");
    const [r] = await makeDepCache({ root: join(base, "cache"), exec: f.exec, env: {}, pollMs: 5 }).prepare({ wt, repoKey: "repo-5731e" });
    assert.notEqual(r.status, "failed", JSON.stringify(r));
    assert.ok(f.calls.filter((c) => c.cmd === "poetry").every((c) => c.via === "python3.11"), JSON.stringify(f.calls.map((c) => c.via)));
  });
  it("#5731 a build-incompatibility failure under the pin is retried under the next in-range interpreter", async () => {
    const f = fakeExec({ pythons: { python3: "3.14.0", "python3.11": "3.11.8", "python3.12": "3.12.3" } });
    const { base, wt } = project("^3.11", "3.11");
    const [r] = await makeDepCache({ root: join(base, "cache"), exec: wrap(f, ["python3.11"]), env: {}, pollMs: 5 }).prepare({ wt, repoKey: "repo-5731f" });
    assert.notEqual(r.status, "failed", JSON.stringify(r));
    assert.ok(f.calls.some((c) => c.cmd === "poetry" && c.args[0] === "install" && c.via !== "python3.11"), JSON.stringify(f.calls.map((c) => c.via)));
  });
  it("#5731 when every candidate fails the reason names the interpreters tried", async () => {
    const f = fakeExec({ pythons: { python3: "3.14.0", "python3.11": "3.11.8" } });
    const { base, wt } = project("^3.11", "3.11");
    const [r] = await makeDepCache({ root: join(base, "cache"), exec: wrap(f, ["python3.11", "python3.14", "python3"]), env: {}, pollMs: 5 }).prepare({ wt, repoKey: "repo-5731g" });
    assert.equal(r.status, "failed", JSON.stringify(r));
    assert.match(r.reason, /3\.11/);
    assert.match(r.reason, /tried/);
    assert.equal(r.code, "env.setup_failed");
    assert.match(r.reason, /interpreters used: 3\.11, 3\.14/);
    assert.match(r.reason, /in-range alternatives not tried: none/);
  });
  it("#5731 a failing install is cached per (lock, interpreter): the second prepare does not re-run it", async () => {
    const f = fakeExec({ pythons: { python3: "3.11.8" } });
    const { base, wt } = project("3.11", "3.11");
    let n = 0;
    const installs = () => n;
    const w = wrap(f, ["python3"]);
    const dc = () => makeDepCache({ root: join(base, "cache"), exec: async (c, a, o) => { if (c === "poetry" && a[0] === "install" && !a.includes("--no-root")) n++; return w(c, a, o); }, env: {}, pollMs: 5 });
    const [r1] = await dc().prepare({ wt, repoKey: "repo-5731i" });
    const n1 = installs();
    const [r2] = await dc().prepare({ wt, repoKey: "repo-5731i" });
    assert.equal(r1.status, "failed", JSON.stringify(r1));
    assert.equal(r2.status, "failed", JSON.stringify(r2));
    assert.ok(n1 >= 1 && installs() === n1, `installs ${n1} then ${installs()}`);
    assert.match(r2.reason, /cached negative result/);
  });
  it("#5731 a failed install is env.setup_failed naming the interpreter used and the in-range alternatives not tried", async () => {
    const f = fakeExec({ pythons: { python3: "3.14.0", "python3.11": "3.11.8", "python3.12": "3.12.3" } });
    const { base, wt } = project("^3.11", "3.11");
    const exec = async (cmd, args, o) => {
      const rest = cmd === "poetry" ? args : args.slice(2);
      if (cmd === "python3.11" && rest[0] === "install" && !args.includes("--no-root")) throw Object.assign(new Error("install failed"), { stderr: "boom" });
      return f.exec(cmd, args, o);
    };
    const [r] = await makeDepCache({ root: join(base, "cache"), exec, env: {}, pollMs: 5 }).prepare({ wt, repoKey: "repo-5731h" });
    assert.equal(r.status, "failed", JSON.stringify(r));
    assert.equal(r.code, "env.setup_failed");
    assert.match(r.reason, /interpreters used: 3\.11/);
    assert.match(r.reason, /in-range alternatives not tried: .*python3\.12/);
  });
});

describe("depcache (#5819): a failed publish or materialize never touches workspace package sources", () => {
  const sh = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8" });
  const SRC = Array.from({ length: 6 }, (_, i) => `packages/adapters/src/f${i}.ts`);
  /** A pnpm workspace in a real git repo; node_modules ignored. */
  const wsRepo = (base, name) => {
    const wt = join(base, "wt", name);
    mkdirSync(wt, { recursive: true });
    put(join(wt, "package.json"), '{"name":"web","private":true}');
    put(join(wt, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
    put(join(wt, "pnpm-lock.yaml"), "lockfileVersion: 9\nlodash: 4.17.21\n");
    put(join(wt, "packages/a/package.json"), '{"name":"a"}');
    put(join(wt, "packages/adapters/package.json"), '{"name":"@scope/adapters"}');
    for (const f of SRC) put(join(wt, f), `export const v = "${f}";\n`);
    put(join(wt, ".gitignore"), "node_modules/\n");
    sh(wt, "init", "-q"); sh(wt, "config", "user.email", "t@t"); sh(wt, "config", "user.name", "t");
    sh(wt, "add", "-A"); sh(wt, "commit", "-q", "-m", "base");
    return wt;
  };
  /** Real git; the fake pnpm, plus pnpm's link of the workspace package (absolute, as a Windows junction reads back). */
  const wsExec = (f) => async (cmd, args, o = {}) => {
    if (cmd === "git") return execFileSync("git", args, { cwd: o.cwd, encoding: "utf8" });
    const out = await f.exec(cmd, args, o);
    if (cmd === "pnpm" && !args.includes("--offline")) {
      mkdirSync(join(o.cwd, "node_modules/@scope"), { recursive: true });
      symlinkSync(join(o.cwd, "packages/adapters"), join(o.cwd, "node_modules/@scope/adapters"));
    }
    return out;
  };
  const eperm = () => Object.assign(new Error("EPERM: operation not permitted, symlink"), { code: "EPERM" });
  /** Windows without the symlink privilege, where a junction reads as a plain directory (the worst case for a tree walk). */
  const winFs = ({ junctions = true, extra = {} } = {}) => ({
    ...fs,
    readdirSync: (p, o) => {
      const l = fs.readdirSync(p, o);
      if (!o?.withFileTypes) return l;
      return l.map((e) => {
        if (!e.isSymbolicLink()) return e;
        let dir = false;
        try { dir = fs.statSync(join(p, e.name)).isDirectory(); } catch { /* dangling */ }
        return dir ? { name: e.name, isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false } : e;
      });
    },
    symlinkSync: (t, p, type) => { if (type !== "junction" || !junctions) throw eperm(); return fs.symlinkSync(t, p); },
    ...extra,
  });
  const clean = (wt) => sh(wt, "status", "--porcelain").trim();
  const filesUnder = (dir) => { const out = []; const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else out.push(p); } }; walk(dir); return out; };

  it("publish: a link to a workspace package is recreated (a junction on EPERM), never entered, copied or chmodded", async () => {
    const base = scratch(), root = join(base, "cache"), wt = wsRepo(base, "a");
    const before = statSync(join(wt, SRC[0]));
    const [r] = await makeDepCache({ root, exec: wsExec(fakeExec()), env: {}, fs: winFs(), platform: "win32", pollMs: 5 }).prepare({ wt, repoKey: "r" });
    assert.equal(r.status, "miss-installed", JSON.stringify(r));
    assert.equal(r.published, true, r.reason);
    assert.equal(clean(wt), "", "every tracked file untouched");
    assert.equal(statSync(join(wt, SRC[0])).mode, before.mode, "the source was not made read-only through a hardlink");
    const [snap] = snapDirs(root, "pnpm");
    assert.ok(lstatSync(join(snap, "node_modules/@scope/adapters")).isSymbolicLink(), "the snapshot holds a link, not the package");
    const inos = new Set(SRC.map((f) => statSync(join(wt, f)).ino));
    assert.deepEqual(filesUnder(snap).filter((p) => !lstatSync(p).isSymbolicLink() && inos.has(statSync(p).ino)), [], "no workspace source is hardlinked into the cache");
  });

  it("a publish that fails mid-way (EPERM, no junction either) leaves every tracked file and no tmp dir", async () => {
    const base = scratch(), root = join(base, "cache"), wt = wsRepo(base, "a");
    const [r] = await makeDepCache({ root, exec: wsExec(fakeExec()), env: {}, fs: winFs({ junctions: false }), platform: "win32", pollMs: 5 }).prepare({ wt, repoKey: "r" });
    assert.equal(r.status, "miss-installed");
    assert.equal(r.published, false);
    assert.match(r.reason, /^publish failed: EPERM/);
    assert.equal(clean(wt), "");
    for (const f of SRC) assert.ok(existsSync(join(wt, f)), f);
    assert.equal(r.restore, undefined, "nothing was missing");
    assert.deepEqual(readdirSync(join(root, "r")).filter((n) => /\.tmp-/.test(n)), []);
    assert.equal(snapDirs(root, "pnpm").length, 0);
  });

  it("tracked files that go missing during a failed publish are checked out again, with the evidence on the result", async () => {
    const base = scratch(), root = join(base, "cache"), wt = wsRepo(base, "a");
    let hit = false;
    const destructive = { ...fs, linkSync: (s, d) => { if (!hit) { hit = true; rmSync(join(wt, "packages/adapters/src"), { recursive: true }); throw eperm(); } return fs.linkSync(s, d); } };
    const [r] = await makeDepCache({ root, exec: wsExec(fakeExec()), env: {}, fs: destructive, pollMs: 5 }).prepare({ wt, repoKey: "r" });
    assert.equal(r.published, false);
    assert.deepEqual({ restored: r.restore.restored, missing: r.restore.missing }, { restored: SRC.length, missing: 0 });
    assert.deepEqual([...r.restore.sample].sort(), [...SRC].sort());
    assert.equal(clean(wt), "", "the worktree is whole again before the lane goes on");
  });

  it("materialize: a failed repair removes the linked trees without following the workspace link", async () => {
    const base = scratch(), root = join(base, "cache");
    const a = wsRepo(base, "a");
    const [ra] = await makeDepCache({ root, exec: wsExec(fakeExec()), env: {}, pollMs: 5 }).prepare({ wt: a, repoKey: "r" });
    assert.equal(ra.published, true, ra.reason);
    const b = wsRepo(base, "b");
    const [rb] = await makeDepCache({ root, exec: wsExec(fakeExec({ failRepair: true })), env: {}, fs: winFs(), platform: "win32", pollMs: 5 }).prepare({ wt: b, repoKey: "r" });
    assert.equal(rb.status, "materialize-fallback", JSON.stringify(rb));
    for (const wt of [a, b]) { assert.equal(clean(wt), "", wt); for (const f of SRC) assert.ok(existsSync(join(wt, f)), `${wt} ${f}`); }
  });

  it("safeRm unlinks links, never their targets, and refuses a worktree path outside node_modules/.venv", async () => {
    const base = scratch(), wt = wsRepo(base, "a");
    const cache = makeDepCache({ root: join(base, "cache"), exec: wsExec(fakeExec()), env: {}, fs: winFs(), platform: "win32" });
    mkdirSync(join(wt, "node_modules/@scope"), { recursive: true });
    symlinkSync(join(wt, "packages/adapters"), join(wt, "node_modules/@scope/adapters"));
    put(join(wt, "node_modules/x/index.js"), "x");
    assert.throws(() => cache.safeRm(join(wt, "packages"), wt), (e) => e.code === "EFORGE_PROTECTED");
    cache.safeRm(join(wt, "node_modules"), wt);
    assert.ok(!existsSync(join(wt, "node_modules")));
    assert.equal(clean(wt), "");
  });
});

describe("#6644 workflow setup installs", () => {
  const PY = { eco: "pip", specs: ["libcst"], line: "pip install libcst", job: "gha:ci:spec", step: "Install libcst" };
  const NODE = { eco: "npm", specs: ["ts-morph@23.0.0"], line: "npm install ts-morph@23.0.0", job: "gha:ci:ast", step: "Install ts-morph" };
  const hashOf = (installs) => `h${installs.length}${installs[0].eco}`;
  /** Fake installer: creates what the real one leaves under --target/--prefix; refuses the network on request. */
  const setupExec = ({ offline = false, fail = null } = {}) => {
    const calls = [];
    const exec = async (cmd, args, o) => {
      calls.push([cmd, ...args]);
      if (offline) throw new Error("network unreachable");
      if (fail && args.includes(fail)) throw new Error("no matching distribution");
      const at = (flag) => args[args.indexOf(flag) + 1];
      if (cmd === "python3") put(join(at("--target"), "bin", "libcst-tool"), "#!py\n", 0o755);
      if (cmd === "npm") put(join(at("--prefix"), "node_modules", ".bin", "ts-morph"), "#!js\n", 0o755);
      return "";
    };
    return { exec, calls };
  };
  const scanOf = (installs, skipped = []) => async () => ({ installs, skipped, hash: hashOf(installs) });
  for (const [name, inst, probe] of [["python", [PY], "py/bin/libcst-tool"], ["node", [NODE], "node/node_modules/.bin/ts-morph"]]) {
    it(`${name} repo: installs once outside the worktree, then the second lane hits with no network`, async () => {
      const base = scratch(), root = join(base, "cache"), wt1 = join(base, "wt1"), wt2 = join(base, "wt2");
      mkdirSync(wt1); mkdirSync(wt2);
      const first = setupExec();
      const r1 = await makeDepCache({ root, exec: first.exec, env: {}, pollMs: 5 }).prepareSetup({ wt: wt1, repoKey: "r", scan: scanOf(inst) });
      assert.equal(r1.status, "installed");
      assert.ok(existsSync(join(dirname(r1.manifest), probe)));
      assert.ok(!r1.manifest.startsWith(wt1), "the store is outside the worktree");
      const m = JSON.parse(readFileSync(r1.manifest, "utf8"));
      assert.deepEqual(m.lines, inst.map((i) => i.line));
      assert.ok(m.env.PATH);
      const offline = setupExec({ offline: true });
      const r2 = await makeDepCache({ root, exec: offline.exec, env: {}, pollMs: 5 }).prepareSetup({ wt: wt2, repoKey: "r", scan: scanOf(inst) });
      assert.equal(r2.status, "hit");
      assert.equal(offline.calls.length, 0);
      assert.deepEqual(readdirSync(wt1), [], "no workspace source touched");
    });
  }
  it("a failed install is reported with the failing step and leaves a marker, never a half store", async () => {
    const base = scratch(), root = join(base, "cache"), wt = join(base, "wt");
    mkdirSync(wt);
    const f = setupExec({ fail: "libcst" });
    const r = await makeDepCache({ root, exec: f.exec, env: {}, pollMs: 5 }).prepareSetup({ wt, repoKey: "r", scan: scanOf([PY]) });
    assert.equal(r.status, "failed"); assert.equal(r.step, "Install libcst"); assert.equal(r.eco, null);
    assert.match(r.reason, /Install libcst/);
    const marker = join(root, "r", "setup", `setup-${hashOf([PY])}.failed.json`);
    assert.equal(JSON.parse(readFileSync(marker, "utf8")).step, "Install libcst");
    assert.ok(!existsSync(join(root, "r", "setup", `setup-${hashOf([PY])}`)));
  });
  it("prepare adds a setup row only when workflows install something; lockfile rows are unchanged", async () => {
    const base = scratch(), root = join(base, "cache"), wt = join(base, "wt");
    mkdirSync(wt);
    const f = setupExec();
    const none = await makeDepCache({ root, exec: f.exec, env: {}, pollMs: 5 }).prepare({ wt, repoKey: "r" });
    assert.equal(none.some((r) => r.eco === "setup"), false);
    assert.equal(none[0].reason, "no lockfile");
  });
});
