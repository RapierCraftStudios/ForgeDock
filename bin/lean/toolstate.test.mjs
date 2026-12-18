// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpDir } from "../tests/_tmp.mjs";
import { isToolState, denied, untrackToolState, unstageToolState, gitignoreAdditions, clearLaneScratch } from "./toolstate.mjs";

const sh = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8" });
const put = (cwd, f, t = "x\n") => { mkdirSync(dirname(join(cwd, f)), { recursive: true }); writeFileSync(join(cwd, f), t); };
const repo = () => {
  const d = tmpDir("toolstate-repo-");
  sh(d, "init", "-q", "-b", "main"); sh(d, "config", "user.email", "t@t"); sh(d, "config", "user.name", "t");
  put(d, "src/a.js"); put(d, ".gitignore", "next-env.d.ts\n"); sh(d, "add", "-A"); sh(d, "commit", "-q", "-m", "base");
  sh(d, "checkout", "-q", "-b", "lane");
  return d;
};
const gitIn = (d) => async (args) => execFileSync("git", args, { cwd: d, encoding: "utf8" });

describe("isToolState (#4590)", () => {
  it("matches scratch and caches at any depth, nothing else", () => {
    for (const p of [".forge-lean/result.json", ".forge-lean/logs/x", "apps/worker/.eslintcache", ".eslintcache", "a/b/tsconfig.tsbuildinfo"]) assert.ok(isToolState(p), p);
    for (const p of ["src/eslintcache.ts", "src/.eslintcache.md", "forge-lean/x", "docs/.forge-lean.md", "apps/web/next-env.d.ts", "x.tsbuildinfo.json"]) assert.ok(!isToolState(p), p);
  });
  it("next-env.d.ts only when the repo ignores it", () => {
    assert.ok(isToolState("apps/web/next-env.d.ts", { nextEnvIgnored: true }));
    assert.deepEqual(denied(["a", ".eslintcache"]), [".eslintcache"]);
  });
});

describe("untrackToolState on a real repo (#4590)", () => {
  it("removes what the lane added, keeps product files and files the base tracks, then a second run is a no-op", async () => {
    const d = repo();
    put(d, "src/b.js"); put(d, ".forge-lean/result.json"); put(d, "apps/worker/.eslintcache"); put(d, "apps/web/next-env.d.ts");
    sh(d, "add", "-f", "-A");
    sh(d, "commit", "-q", "-m", "lane");
    const events = [];
    const removed = await untrackToolState({ git: gitIn(d), base: "main", ev: (e) => events.push(e) });
    assert.deepEqual(removed.sort(), [".forge-lean/result.json", "apps/web/next-env.d.ts", "apps/worker/.eslintcache"]);
    assert.equal(events[0].event, "TOOLSTATE_UNTRACKED");
    assert.deepEqual(sh(d, "diff", "--name-only", "main...HEAD").trim().split("\n"), ["src/b.js"]);
    assert.ok(sh(d, "status", "--porcelain").includes("?? .forge-lean/") || sh(d, "ls-files", "--others").includes(".forge-lean"), "files stay on disk");
    assert.deepEqual(await untrackToolState({ git: gitIn(d), base: "main" }), []);
  });

  it("a cache the base already tracks is the repo's own choice and stays", async () => {
    const d = repo(); sh(d, "checkout", "-q", "main");
    put(d, "pkg/.eslintcache"); sh(d, "add", "-A"); sh(d, "commit", "-q", "-m", "base cache"); sh(d, "checkout", "-q", "lane"); sh(d, "merge", "-q", "main");
    put(d, "src/c.js"); sh(d, "add", "-A"); sh(d, "commit", "-q", "-m", "lane");
    assert.deepEqual(await untrackToolState({ git: gitIn(d), base: "main" }), []);
    assert.ok(sh(d, "ls-files").includes("pkg/.eslintcache"));
  });

  it("a git failure never throws", async () => {
    const events = [];
    assert.deepEqual(await untrackToolState({ git: async () => { throw new Error("boom"); }, base: "main", ev: (e) => events.push(e) }), []);
    assert.equal(events[0].event, "TOOLSTATE_UNTRACK_FAILED");
  });
});

describe("unstageToolState (#4590)", () => {
  it("a checkpoint's add -A stages the work but not the scratch or caches", async () => {
    const d = repo(); put(d, "src/b.js"); put(d, ".eslintcache"); put(d, ".forge-lean/x");
    sh(d, "add", "-A", "-f");
    assert.equal(await unstageToolState(gitIn(d)), true);
    assert.equal(sh(d, "diff", "--cached", "--name-only").trim(), "src/b.js");
  });
  it("only tool state staged: nothing to commit", async () => {
    const d = repo(); put(d, ".eslintcache"); sh(d, "add", "-f", ".eslintcache");
    assert.equal(await unstageToolState(gitIn(d)), false);
  });
});

describe("gitignoreAdditions (#4590)", () => {
  it("adds only the missing lines, and next-env.d.ts only for Next.js", () => {
    assert.deepEqual(gitignoreAdditions(""), [".forge-lean/", ".eslintcache", "*.tsbuildinfo"]);
    assert.deepEqual(gitignoreAdditions("node_modules\n/.eslintcache\n.forge-lean/\n"), ["*.tsbuildinfo"]);
    assert.deepEqual(gitignoreAdditions(".forge-lean/\n.eslintcache\n*.tsbuildinfo\n"), []);
    assert.deepEqual(gitignoreAdditions(".forge-lean/\n.eslintcache\n*.tsbuildinfo\n", { next: true }), ["next-env.d.ts"]);
  });
});

describe("lane scratch is untracked and cleared (#4880)", () => {
  it("clearLaneScratch drops tracked and untracked on-disk scratch and leaves product files", async () => {
    const d = repo();
    put(d, ".forge-lean/result.json"); sh(d, "add", "-f", "-A"); sh(d, "commit", "-q", "-m", "tracked scratch");
    const fs = { exists: async (p) => existsSync(p) };
    assert.equal(await clearLaneScratch({ git: gitIn(d), fs, cwd: d }), true);
    assert.ok(!existsSync(join(d, ".forge-lean")));
    assert.equal(sh(d, "ls-files", ".forge-lean").trim(), "");
    assert.ok(existsSync(join(d, "src/a.js")));
    assert.equal(await clearLaneScratch({ git: gitIn(d), fs, cwd: d }), false, "nothing left to clear");
  });
  it("clearLaneScratch never throws, with or without fs.exists", async () => {
    const boom = async () => { throw new Error("git down"); };
    assert.equal(await clearLaneScratch({ git: boom, fs: {}, cwd: "/nope" }), false);
    assert.equal(await clearLaneScratch({ git: boom, fs: { exists: boom }, cwd: "/nope" }), false);
  });
  it("a checkpoint after add -A never commits .forge-lean files", async () => {
    const d = repo();
    put(d, ".forge-lean/investigation.md"); put(d, "src/b.js");
    sh(d, "add", "-f", "-A");
    assert.equal(await unstageToolState(gitIn(d)), true);
    sh(d, "commit", "-q", "-m", "checkpoint");
    assert.equal(sh(d, "ls-tree", "-r", "--name-only", "HEAD").split("\n").filter((f) => f.startsWith(".forge-lean/")).length, 0);
  });
  it("this repo ignores .forge-lean/ and no longer tracks it", () => {
    const root = join(dirname(new URL(import.meta.url).pathname), "..", "..");
    assert.ok(readFileSync(join(root, ".gitignore"), "utf8").split(/\r?\n/).includes(".forge-lean/"));
    assert.equal(execFileSync("git", ["ls-files", ".forge-lean"], { cwd: root, encoding: "utf8" }).trim(), "");
  });
});

describe("generated requirements.txt is untracked in a Poetry project (#4959)", () => {
  const lane = (poetry, files) => {
    const d = tmpDir("toolstate-poetry-");
    sh(d, "init", "-q", "-b", "main"); sh(d, "config", "user.email", "t@t"); sh(d, "config", "user.name", "t");
    put(d, "pyproject.toml", poetry ? "[tool.poetry]\nname = \"x\"\n" : "[project]\nname = \"x\"\n");
    sh(d, "add", "-A"); sh(d, "commit", "-q", "-m", "base"); sh(d, "checkout", "-q", "-b", "lane");
    for (const f of files) put(d, f);
    sh(d, "add", "-A"); sh(d, "commit", "-q", "-m", "lane");
    return d;
  };
  it("drops an added requirements.txt, keeps product files and contract-listed ones", async () => {
    const d = lane(true, ["services/worker/requirements.txt", "services/worker/app.py", "services/api/requirements.txt"]);
    const removed = await untrackToolState({ git: gitIn(d), base: "main", keep: ["services/api/requirements.txt"] });
    assert.deepEqual(removed, ["services/worker/requirements.txt"]);
    assert.deepEqual(sh(d, "diff", "--name-only", "main...HEAD").trim().split("\n"), ["services/api/requirements.txt", "services/worker/app.py"]);
  });
  it("a non-Poetry project is untouched", async () => {
    const d = lane(false, ["requirements.txt"]);
    assert.deepEqual(await untrackToolState({ git: gitIn(d), base: "main" }), []);
  });
});

describe("generated artifacts are stripped before push (#6273)", () => {
  const lane = (files, { gitignore = null, baseFiles = [] } = {}) => {
    const d = tmpDir("toolstate-art-");
    sh(d, "init", "-q", "-b", "main"); sh(d, "config", "user.email", "t@t"); sh(d, "config", "user.name", "t");
    put(d, "src/a.js"); if (gitignore !== null) put(d, ".gitignore", gitignore);
    for (const f of baseFiles) put(d, f);
    sh(d, "add", "-A"); sh(d, "commit", "-q", "-m", "base"); sh(d, "checkout", "-q", "-b", "lane");
    for (const f of files) put(d, f);
    return d;
  };
  const commitForced = (d) => { sh(d, "add", "-f", "-A"); sh(d, "commit", "-q", "-m", "lane"); };
  const laneFiles = (d) => sh(d, "diff", "--name-only", "main...HEAD").trim().split("\n").filter(Boolean);

  it("python: pytest cache force-added is stripped, tests stay", async () => {
    const d = lane(["tests/__pycache__/t.cpython-312-pytest-7.4.4.pyc", "tests/test_x.py", ".pytest_cache/v/x"], { gitignore: "__pycache__/\n" });
    commitForced(d);
    const events = [];
    await untrackToolState({ git: gitIn(d), base: "main", ev: (e) => events.push(e) });
    assert.deepEqual(laneFiles(d), ["tests/test_x.py"]);
    const e = events.find((x) => x.event === "ARTIFACTS_STRIPPED");
    assert.equal(e.count, 2); assert.equal(e.denied, 2); assert.equal(e.hasGitignore, true);
  });
  it("node: node_modules is stripped with no .gitignore at all", async () => {
    const d = lane(["node_modules/a/index.js", "pkg/node_modules/b.js", "pkg/index.js"]);
    commitForced(d);
    const events = [];
    await untrackToolState({ git: gitIn(d), base: "main", ev: (e) => events.push(e) });
    assert.deepEqual(laneFiles(d), ["pkg/index.js"]);
    assert.equal(events.find((x) => x.event === "ARTIFACTS_STRIPPED").hasGitignore, false);
  });
  it("rust: target/ goes only beside a Cargo.toml; .class always", async () => {
    const d = lane(["crates/x/Cargo.toml", "crates/x/target/debug/x", "target/notes.txt", "Main.class"]);
    commitForced(d);
    await untrackToolState({ git: gitIn(d), base: "main" });
    assert.deepEqual(laneFiles(d), ["crates/x/Cargo.toml", "target/notes.txt"]);
  });
  it("a file the repo's own .gitignore matches, force-added, is stripped; a contract deliverable is kept", async () => {
    const d = lane(["gen/out.txt", "gen/keep.txt", "src/b.js"], { gitignore: "gen/\n" });
    commitForced(d);
    const events = [];
    await untrackToolState({ git: gitIn(d), base: "main", keep: ["gen/keep.txt"], ev: (e) => events.push(e) });
    assert.deepEqual(laneFiles(d), ["gen/keep.txt", "src/b.js"]);
    assert.equal(events.find((x) => x.event === "ARTIFACTS_STRIPPED").ignored, 1);
  });
  it("dist/ is stripped when the base tracks none, kept when the base tracks one", async () => {
    const d = lane(["pkg/dist/a.js", "web/dist/b.js", "web/src.js"], { baseFiles: ["web/dist/old.js"] });
    commitForced(d);
    await untrackToolState({ git: gitIn(d), base: "main" });
    assert.deepEqual(laneFiles(d), ["web/dist/b.js", "web/src.js"]);
  });
  it("a base-tracked artifact is never touched; a clean lane is a no-op", async () => {
    const d = lane(["src/b.js"], { baseFiles: ["vendor/node_modules/x.js"] });
    commitForced(d);
    assert.deepEqual(await untrackToolState({ git: gitIn(d), base: "main" }), []);
  });
  it("checkpoint: add -A then unstage leaves the work and drops the artifacts", async () => {
    const d = lane(["src/b.js", "pkg/__pycache__/x.pyc"]);
    sh(d, "add", "-f", "-A");
    const events = [];
    assert.equal(await unstageToolState(gitIn(d), { ev: (e) => events.push(e) }), true);
    assert.equal(sh(d, "diff", "--cached", "--name-only").trim(), "src/b.js");
    assert.equal(events[0].event, "ARTIFACTS_STRIPPED"); assert.equal(events[0].count, 1);
  });
  it("sparse/excludesFile-less sandbox: the artifact is stripped even when core.excludesFile points nowhere", async () => {
    const d = lane(["a/__pycache__/m.pyc"], { gitignore: "__pycache__/\n" });
    sh(d, "config", "core.excludesFile", "/nonexistent/ignore"); sh(d, "config", "core.sparseCheckout", "true");
    commitForced(d);
    const events = [];
    await untrackToolState({ git: gitIn(d), base: "main", ev: (e) => events.push(e) });
    assert.deepEqual(laneFiles(d), []);
    assert.equal(events.find((x) => x.event === "ARTIFACTS_STRIPPED").excludesFile, "/nonexistent/ignore");
  });
});

describe("oversize files (#6924)", () => {
  const big = (n) => "x".repeat(n);
  it("oversize file is unstaged and logged; small files stay", async () => {
    const d = repo(); put(d, "web/core.123", big(5000)); put(d, "src/b.js");
    sh(d, "add", "-A"); const evs = [];
    await unstageToolState(gitIn(d), { ev: (e) => evs.push(e), maxBytes: 1000 });
    const staged = sh(d, "diff", "--cached", "--name-only").split("\n").filter(Boolean);
    assert.deepEqual(staged, ["src/b.js"]);
    assert.ok(evs.some((e) => e.event === "OVERSIZE_STRIPPED" && e.sample.includes("web/core.123")));
  });
  it("a committed oversize blob is dropped from base..HEAD, other work kept", async () => {
    const d = repo(); put(d, "web/core.9", big(5000)); put(d, "src/keep.js", "k\n");
    sh(d, "add", "-A"); sh(d, "commit", "-q", "-m", "feat: work");
    const evs = [];
    const dropped = await untrackToolState({ git: gitIn(d), base: "main", ev: (e) => evs.push(e), maxBytes: 1000 });
    assert.deepEqual(dropped, []);
    assert.ok(evs.some((e) => e.event === "OVERSIZE_STRIPPED"));
    assert.equal(sh(d, "ls-tree", "-r", "--name-only", "HEAD").includes("web/core.9"), false);
    assert.ok(existsSync(join(d, "web/core.9")), "file stays on disk");
    assert.ok(sh(d, "ls-tree", "-r", "--name-only", "HEAD").includes("src/keep.js"));
    assert.equal(sh(d, "log", "--format=%s", "main..HEAD").trim(), "feat: work");
    assert.equal(sh(d, "rev-list", "--count", "main..HEAD").trim(), "1");
  });
  it("nothing is rewritten when no blob exceeds the cap", async () => {
    const d = repo(); put(d, "src/c.js"); sh(d, "add", "-A"); sh(d, "commit", "-q", "-m", "c");
    const head = sh(d, "rev-parse", "HEAD");
    await untrackToolState({ git: gitIn(d), base: "main", maxBytes: 1000 });
    assert.equal(sh(d, "rev-parse", "HEAD"), head);
  });
});
