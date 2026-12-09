// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6833: release guide section, folklore scan, session-start injection and the doctor check.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpDir } from "../tests/_tmp.mjs";
import { renderReleasesSection, promotionMode, scanText, scanInstructionFiles, conflictLine, conflictDetail, RELEASE_GUIDE } from "./release-guide.mjs";

const ROOT = resolve(import.meta.dirname, "../..");
const FOLKLORE_CLAUDE_MD = [
  "# Project rules",
  "",
  "Be nice.",
  "## Release procedure",
  "- Freeze staging during a release; no merges until it is out.",
  "- Then merge staging into main by hand: `gh pr merge 12 --merge` on the release PR.",
  "- Pause the batches until the release ships.",
  "- Run `forgedock release` for the real thing.",
  "",
].join("\n");

describe("renderReleasesSection (#6833)", () => {
  it("states the rules in 6-10 bullet lines with the guide path", () => {
    const t = renderReleasesSection({ release: { mode: "snapshot" }, branches: { staging: "staging", default: "main" } }, { guide: "/x/docs/RELEASES.md" });
    const bullets = t.split("\n").filter((l) => l.startsWith("- "));
    assert.ok(bullets.length >= 6 && bullets.length <= 10, String(bullets.length));
    assert.match(t, /`forgedock release` is the only entrypoint/);
    assert.match(t, /forgedock release fix/);
    assert.match(t, /\/x\/docs\/RELEASES\.md/);
  });
  it("managed snapshot section points at --resume, never release fix", () => {
    const t = renderReleasesSection({ release: { mode: "snapshot", managed: true } });
    assert.doesNotMatch(t, /release fix/);
    assert.match(t, /forgedock release --resume <id>/);
    assert.match(renderReleasesSection({ release: { mode: "snapshot", managed: false } }), /release fix <id> --pr/);
  });
  it("states snapshot-only procedures only in snapshot mode", () => {
    const snap = renderReleasesSection({ release: { mode: "snapshot" } });
    assert.match(snap, /pinned `release\/<id>` branch/);
    assert.match(snap, /forgedock release fix <id> --pr <N>/);
    const def = renderReleasesSection({});
    assert.doesNotMatch(def, /release fix/);
    assert.doesNotMatch(def, /release\/<id>/);
    assert.match(def, /fresh `forgedock release`/);
  });
  it("renders the configured promotion mode", () => {
    assert.match(renderReleasesSection({ release: { promotion: "auto" }, branches: { default: "prod" } }), /release\.promotion: auto`: the tool merges the release PR into `prod` itself/);
    assert.match(renderReleasesSection({ release: { promotion: "owner" } }), /release\.promotion: owner`: the tool stops at GATE_PASS and asks the owner to merge/);
    assert.match(renderReleasesSection({}), /unless `--merge` or `release\.auto_merge` is set/);
    assert.equal(promotionMode({ auto_merge: "true" }), "auto");
    assert.equal(promotionMode({ promotion: "owner", auto_merge: "true" }), "owner");
    assert.equal(promotionMode({ promotion: "bogus" }), "opt-in");
  });
  it("snapshot mode says never freeze; the default says never pause yourself", () => {
    assert.match(renderReleasesSection({ release: { mode: "snapshot" } }), /Rolling staging: lanes keep merging/);
    assert.match(renderReleasesSection({}), /Never pause batches or freeze/);
  });
});

describe("folklore scan (#6833)", () => {
  it("flags freeze-staging, hand promotion, pause-batches and the procedure heading with file:line; skips lines that point at forgedock release", () => {
    const f = scanText(FOLKLORE_CLAUDE_MD, "CLAUDE.md");
    const by = Object.fromEntries(f.map((x) => [x.line, x.kind]));
    assert.equal(by[4], "own-procedure");
    assert.equal(by[5], "freeze-staging");
    assert.equal(by[6], "manual-promotion");
    assert.equal(by[7], "pause-batches");
    assert.equal(by[8], undefined, "a line that defers to forgedock release is fine");
    assert.ok(f.every((x) => x.file === "CLAUDE.md" && x.suggestion.includes(RELEASE_GUIDE)));
  });
  it("does not flag ordinary text", () => {
    assert.deepEqual(scanText("Use feature branches.\nRun tests before you push.\nThe release notes live in CHANGELOG.md.\n", "CLAUDE.md"), []);
  });
  it("scans the instruction files and one level of @imports; fixtures are read-only", () => {
    const root = tmpDir("rel-guide-");
    writeFileSync(join(root, "CLAUDE.md"), "Hello\n@devdocs/rules.md\n");
    mkdirSync(join(root, "devdocs"));
    writeFileSync(join(root, "devdocs/rules.md"), "ok\nNever merge to main.\n");
    writeFileSync(join(root, "AGENTS.md"), FOLKLORE_CLAUDE_MD);
    const before = readFileSync(join(root, "AGENTS.md"), "utf8");
    const f = scanInstructionFiles(root);
    assert.ok(f.some((x) => x.file === "devdocs/rules.md" && x.line === 2 && x.kind === "never-merge-default"));
    assert.ok(f.some((x) => x.file === "AGENTS.md" && x.line === 5));
    assert.equal(readFileSync(join(root, "AGENTS.md"), "utf8"), before);
    assert.deepEqual(scanInstructionFiles(tmpDir("rel-guide-empty-")), []);
  });
  it("line and detail text name the first file:line", () => {
    const f = scanText(FOLKLORE_CLAUDE_MD, "CLAUDE.md");
    assert.match(conflictLine(f), /CLAUDE\.md:4 .*\(\+3 more\)/);
    assert.equal(conflictLine([]), "");
    assert.match(conflictDetail(f), /CLAUDE\.md:5 \[freeze-staging\]/);
  });
});

const hookEnv = (home) => ({ ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: "1" });
const runHook = (cwd, home) => spawnSync(process.execPath, [join(ROOT, "bin/hooks/session-start.mjs")], { cwd, encoding: "utf8", timeout: 20000, env: hookEnv(home) });

describe("session-start Releases section (#6833)", () => {
  const project = (yaml, files = {}) => {
    const dir = tmpDir("rel-guide-proj-");
    writeFileSync(join(dir, "forge.yaml"), yaml);
    for (const [n, c] of Object.entries(files)) writeFileSync(join(dir, n), c);
    return dir;
  };
  it("contains the Releases section with the configured promotion mode and the guide path", () => {
    const home = tmpDir("rel-guide-home-");
    for (const mode of ["auto", "owner"]) {
      const r = runHook(project(`project:\n  name: p\nbranches:\n  staging: staging\n  default: main\nrelease:\n  promotion: ${mode}\n`), home);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /### Releases \(ForgeDock owns this workflow\)/);
      assert.match(r.stdout, new RegExp(`release\\.promotion: ${mode}`));
      assert.ok(r.stdout.includes(join(ROOT, RELEASE_GUIDE)));
      assert.ok(existsSync(join(ROOT, RELEASE_GUIDE)), "the guide exists");
      assert.doesNotMatch(r.stdout, /carries its own release procedure/);
    }
  });
  it("default config renders today's behaviour and adds a one-line conflict warning for a folklore CLAUDE.md", () => {
    const home = tmpDir("rel-guide-home-");
    const r = runHook(project("project:\n  name: p\n", { "CLAUDE.md": FOLKLORE_CLAUDE_MD }), home);
    assert.match(r.stdout, /unless `--merge` or `release\.auto_merge` is set/);
    const lines = r.stdout.split("\n").filter((l) => l.includes("carries its own release procedure"));
    assert.equal(lines.length, 1);
    assert.match(lines[0], /CLAUDE\.md:4/);
  });
});

describe("doctor release-instruction check (#6833)", () => {
  const doctor = (cwd, home) => {
    mkdirSync(join(home, ".claude"), { recursive: true });
    const env = hookEnv(home);
    for (const k of ["FORGE_HOME", "CLAUDE_CONFIG_DIR"]) delete env[k];
    const r = spawnSync(process.execPath, [join(ROOT, "bin/forgedock.mjs"), "doctor"], { cwd, encoding: "utf8", timeout: 60000, env });
    return (r.stdout ?? "") + (r.stderr ?? "");
  };
  it("flags a fixture CLAUDE.md with a freeze-staging rule and a hand promotion procedure, with file:line", () => {
    const cwd = tmpDir("rel-guide-doctor-");
    writeFileSync(join(cwd, "CLAUDE.md"), FOLKLORE_CLAUDE_MD);
    const out = doctor(cwd, tmpDir("rel-guide-dhome-"));
    assert.match(out, /⚠\s+Release instructions/);
    assert.match(out, /CLAUDE\.md:5 \[freeze-staging\]/);
    assert.match(out, /CLAUDE\.md:6 \[manual-promotion\]/);
    assert.match(out, /pointer to the ForgeDock release guide/);
    assert.equal(readFileSync(join(cwd, "CLAUDE.md"), "utf8"), FOLKLORE_CLAUDE_MD, "never edits the repo");
  });
  it("passes on a repo without release instructions", () => {
    const cwd = tmpDir("rel-guide-doctor2-");
    writeFileSync(join(cwd, "CLAUDE.md"), "Use tabs.\n");
    assert.match(doctor(cwd, tmpDir("rel-guide-dhome2-")), /✔\s+Release instructions/);
  });
});

describe("scanText long lines (#6857)", () => {
  it("scanText skips very long lines", () => {
    const t0 = Date.now();
    assert.deepEqual(scanText("gh pr merge ".repeat(37500), "CLAUDE.md"), []);
    assert.ok(Date.now() - t0 < 1000);
    assert.equal(scanText("x\n" + "gh pr merge 1 --release", "a.md").length, 1);
  });
});
