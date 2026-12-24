// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6426: forge:hold is skipped by every intake path, in every mode, and documented where operators look.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpDir } from "../tests/_tmp.mjs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { HOLD_LABEL, HOLD_DESCRIPTION, HOLD_COLOR, ensureHoldLabel, isHeld, heldReason, closingRefs, staleHolds, holdComment, parseHold, holdStatus, expiredHolds, releaseExpired, HOLD_MARKER, DEFAULT_HOLD_TTL_H, holdReport, holdReportLines, holdEventsArgs, latestLabeledAt } from "./hold.mjs";
import { parityMiss } from "./issuewatch.mjs";
import { parseSelected } from "./reconcile.mjs";
import { orchestrate } from "./orchestrate.mjs";
import { DEFAULT_SKIP_LABELS } from "./issuewatch-parity.mjs";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const issue = (labels, number = 7) => ({ number, labels: labels.map((name) => ({ name })) });

describe("#6426 forge:hold", () => {
  it("isHeld matches the label only", () => {
    assert.equal(isHeld(issue([HOLD_LABEL])), true);
    assert.equal(isHeld([HOLD_LABEL]), true);
    assert.equal(isHeld(issue(["needs-human", "forge:env", "hold"])), false);
    assert.equal(isHeld({}), false);
    assert.equal(heldReason(issue([])), null);
  });
  it("parityMiss logs `held` in every watch mode, with no skip_labels configured", () => {
    for (const mode of ["per-issue", "batch", "release", "triage"]) {
      assert.match(parityMiss(issue([HOLD_LABEL]), { mode, skip_labels: [] }), /^held/, mode);
    }
    assert.equal(parityMiss(issue([]), { mode: "per-issue", skip_labels: [] }), null); // R2: label removed -> eligible
  });
  it("a held issue is not a needs-human skip entry (separate state)", () => {
    assert.ok(!DEFAULT_SKIP_LABELS.includes(HOLD_LABEL));
  });
  it("the --select selector drops held issues and keeps them once released", () => {
    const text = (labels) => JSON.stringify([{ number: 7, labels: labels.map((name) => ({ name })) }, { number: 8, labels: [] }]);
    assert.deepEqual(parseSelected(text([HOLD_LABEL])).map((x) => x.number), [8]);
    assert.deepEqual(parseSelected(text([])).map((x) => x.number), [7, 8]);
  });
  it("the preflight and maintenance listing exclude it", () => {
    assert.match(read("../orchestrate-preflight.mjs"), /"forge:hold"/);
    assert.match(read("../engine-cli.mjs"), /names\.includes\(HOLD_LABEL\)/);
  });
  it("labels.json reserves it with the description", () => {
    const l = JSON.parse(read("../labels.json")).find((x) => x.name === HOLD_LABEL);
    assert.equal(l.description, "Held by an operator; ForgeDock will not claim it");
    assert.equal(HOLD_DESCRIPTION, l.description);
    assert.equal(HOLD_COLOR, l.color);
  });
  it("#6524: ensureHoldLabel force-creates the label and never throws", () => {
    const calls = [];
    ensureHoldLabel((a) => calls.push(a));
    assert.deepEqual(calls, [["label", "create", HOLD_LABEL, "--color", HOLD_COLOR, "--description", HOLD_DESCRIPTION, "--force"]]);
    assert.doesNotThrow(() => ensureHoldLabel(() => { throw new Error("gh"); }));
  });
  it("#6524: init and adopt provision labels through `forgedock labels setup`", () => {
    assert.match(read("../../commands/forgedock-init.md"), /forgedock labels setup/);
    assert.match(read("../../commands/adopt.md"), /forgedock labels setup/);
  });
  it("banner and /issue document --hold", () => {
    assert.match(read("../hooks/session-start.mjs"), /\/issue --hold/);
    assert.match(read("../../commands/issue.md"), /`--hold`/);
  });
  it("R7: forgedock issue hold|release exists", () => {
    const cli = read("../forgedock.mjs");
    assert.match(cli, /case "issue":/);
    assert.match(cli, /--add-label" : "--remove-label", HOLD_LABEL/);
  });
  it("R10: pipeline-status reports stale holds", () => {
    assert.match(read("../../commands/pipeline-status.md"), /stale forge:hold/);
    assert.match(read("../forgedock.mjs"), /sub === "stale-holds"/);
  });
  it("closingRefs finds closing keywords only", () => {
    assert.deepEqual(closingRefs("Closes #12, fixes #3.\nSee #99"), [12, 3]);
    assert.deepEqual(closingRefs("related to #5"), []);
  });
  it("R10: staleHolds reports old holds without an open PR", () => {
    const now = Date.parse("2026-12-10T00:00:00Z");
    const mk = (n, labels, updatedAt) => ({ number: n, labels: labels.map((name) => ({ name })), updatedAt });
    const got = staleHolds([mk(1, [HOLD_LABEL], "2026-11-01T00:00:00Z"), mk(2, [HOLD_LABEL], "2026-11-01T00:00:00Z"), mk(3, [HOLD_LABEL], "2026-12-09T00:00:00Z"), mk(4, [], "2026-11-01T00:00:00Z")], { now, linkedPrIssues: [2] });
    assert.deepEqual(got.map((i) => i.number), [1]);
  });
  it("R1: the orchestrate runner skips a held issue before launch and logs it as held", () => {
    const src = read("./orchestrate.mjs");
    assert.match(src, /isHeld\(names\)\) \{ pending\.splice\(i, 1\); skip\(n, "held \(forge:hold\)/);
  });
  it("R1: autopilot, recover-orphans and signal-planner specs skip forge:hold", () => {
    for (const f of ["autopilot", "recover-orphans", "signal-planner"]) assert.match(read(`../../commands/${f}.md`), /forge:hold/, f);
  });
});

describe("#7070 only a deliberate act lifts forge:hold, never a pull request", () => {
  const hook = new URL("../hooks/pre-tool-use.mjs", import.meta.url).pathname;
  const cli = new URL("../forgedock.mjs", import.meta.url).pathname;
  /** A stub `gh` over one held issue (#7) whose label lives in a file, so whatever removes it is seen by the next read. */
  const world = ({ managed = true } = {}) => {
    const dir = tmpDir("hold7070-"), label = join(dir, "held"), cwd = join(dir, "proj");
    mkdirSync(cwd);
    if (managed) writeFileSync(join(cwd, "forge.yaml"), "project:\n  owner: test\n  repo: test\n");
    writeFileSync(label, "");
    writeFileSync(join(dir, "gh"), `#!/bin/sh
case "$*" in
  "issue edit 7 --remove-label forge:hold"*) rm -f "${label}";;
  "issue view 7 "*) if [ -e "${label}" ]; then echo '{"labels":[{"name":"forge:hold"}]}'; else echo '{"labels":[]}'; fi;;
  "pr view "*) echo '{"title":"t","body":"Fixes #7"}';;
esac
`);
    chmodSync(join(dir, "gh"), 0o755);
    const node = (args, input) => spawnSync(process.execPath, args, { input, encoding: "utf-8", timeout: 20000, cwd, env: { ...process.env, NODE_OPTIONS: "", PATH: `${dir}:${process.env.PATH}`, FORGE_LANE_WORKTREE: "" } });
    return {
      held: () => existsSync(label), unlabel: () => rmSync(label), cli: (...args) => node([cli, "issue", ...args]),
      bash: (command) => node([hook], JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } })),
      /** The issues a standing no:milestone drain launches a lane for, given the labels as they are now. */
      lanes: async () => {
        const ran = [], ac = new AbortController();
        let t = 1_000_000, polls = 0;
        const list = async () => { if (++polls >= 4) ac.abort(); return parseSelected(JSON.stringify([issue(existsSync(label) ? [HOLD_LABEL] : [], 7), issue([], 8)])); };
        await orchestrate({ issues: [], parallel: 2, readBody: async () => "", now: () => t, pollMs: 1000, sleep: async (ms) => { t += Math.max(1, Number(ms) || 0); },
          select: "no:milestone", reconcile: { everyMs: 5000, list }, signal: ac.signal, decide: () => {}, onUpdate: () => {},
          runOne: async (n) => { ran.push(n); return { terminalReason: "merged", pr: 1 }; } });
        return ran.sort();
      },
    };
  };
  it("a held issue that gets a linked PR stays held and is not picked for a lane", async () => {
    for (const managed of [true, false]) for (const word of ["Fixes", "Closes", "Part of"]) {
      const w = world({ managed });
      assert.equal(w.bash(`gh pr create --base staging --title t --body "${word} #7"`).status, 0);
      assert.equal(w.held(), true, `${word}, managed=${managed}`);
      assert.deepEqual(await w.lanes(), [8], `${word}, managed=${managed}`);
    }
  });
  it("`issue pr-check` is gone: no command lifts a hold because a PR links the issue", () => {
    const w = world();
    assert.equal(w.cli("pr-check", "9").status, 1);
    assert.equal(w.held(), true);
  });
  it("removing the label, by hand or with `issue release`, lifts the hold and the issue is picked", async () => {
    for (const lift of [(w) => w.unlabel(), (w) => assert.equal(w.cli("release", "7").status, 0)]) {
      const w = world();
      assert.deepEqual(await w.lanes(), [8]);
      lift(w);
      assert.equal(w.held(), false);
      assert.deepEqual(await w.lanes(), [7, 8]);
    }
  });
});

describe("#6682 forge:hold owner and TTL", () => {
  const T0 = Date.parse("2026-01-01T00:00:00Z");
  const body = (o) => holdComment({ owner: "alice", reason: "building", now: T0, ...o });
  it("the hold comment requires a reason and a positive ttl", () => {
    assert.throws(() => holdComment({ owner: "a", reason: "  " }), /--reason/);
    assert.throws(() => holdComment({ owner: "a" }), /--reason/);
    assert.throws(() => holdComment({ owner: "a", reason: "x", ttlH: 0 }), /--ttl/);
  });
  it("round-trips owner, reason and the default 72h expiry", () => {
    const h = parseHold([{ body: "noise" }, { body: body(), authorAssociation: "OWNER" }]);
    assert.equal(h.owner, "alice");
    assert.equal(h.expires, new Date(T0 + DEFAULT_HOLD_TTL_H * 3600000).toISOString());
    assert.match(body(), new RegExp(`^${HOLD_MARKER} \\{`));
  });
  it("expires after the TTL, not before; a hold with no record is ownerless", () => {
    const c = [{ body: body({ ttlH: 1 }), authorAssociation: "MEMBER" }];
    assert.equal(holdStatus(c, { now: T0 + 3599000 }).expired, false);
    assert.equal(holdStatus(c, { now: T0 + 3601000 }).expired, true);
    assert.equal(holdStatus([], { now: T0 }).ownerless, true);
    assert.equal(holdStatus([{ body: "FORGE:HOLD {bad" }], { now: T0 }).ownerless, true);
  });
  it("ignores hold records from untrusted commenters", () => {
    const forged = { body: body({ ttlH: 1 }), authorAssociation: "NONE" };
    assert.equal(parseHold([forged]), null);
    const real = { body: body({ ttlH: 100 }), authorAssociation: "OWNER" };
    assert.equal(parseHold([real, forged]).owner, "alice");
    assert.equal(holdStatus([forged], { now: T0 + 2 * 3600000 }).expired, false);
    assert.equal(holdStatus([forged], { now: T0 }).ownerless, true);
    assert.equal(parseHold([{ body: body() }]), null);
  });
  it("releaseExpired releases only expired holds and comments why", () => {
    const calls = [];
    const gh = (a) => { calls.push(a); if (a[1] === "view") return JSON.stringify({ comments: [{ body: body({ ttlH: a[2] === "1" ? 1 : 100 }), authorAssociation: "OWNER" }] }); return ""; };
    assert.deepEqual(expiredHolds([1, 2], gh, { now: T0 + 2 * 3600000 }).map((h) => h.number), [1]);
    calls.length = 0;
    assert.deepEqual(releaseExpired([1, 2], gh, { now: T0 + 2 * 3600000 }), [1]);
    assert.ok(calls.some((a) => a[1] === "edit" && a[2] === "1" && a.includes("--remove-label")));
    assert.ok(!calls.some((a) => a[1] === "edit" && a[2] === "2"));
    assert.deepEqual(releaseExpired([3], () => { throw new Error("gh"); }, { now: T0 }), []);
  });
  it("holdReport lists expired and ownerless holds for --status and skips live ones", async () => {
    const gh = (a) => JSON.stringify({ comments: a[2] === "1" ? [{ body: body({ ttlH: 1 }), authorAssociation: "MEMBER" }] : a[2] === "2" ? [] : [{ body: body({ ttlH: 100 }), authorAssociation: "OWNER" }] });
    const rows = await holdReport([1, 2, 3], gh, { now: T0 + 2 * 3600000 });
    assert.deepEqual(rows.map((r) => [r.number, r.expired, r.ownerless]), [[1, true, false], [2, false, true]]);
    const lines = holdReportLines(rows);
    assert.match(lines[0], /#1: EXPIRED/);
    assert.match(lines[1], /#2: OWNERLESS.*escalated/);
  });
});

describe("#6843 stale hold records and the CLI owner lookup", () => {
  const T0 = Date.UTC(2026, 11, 1);
  const rec = (ttlH, at, assoc = "OWNER") => ({ body: holdComment({ owner: "alice", reason: "r", ttlH, now: at }), authorAssociation: assoc, createdAt: new Date(at).toISOString() });
  it("a record older than the latest forge:hold label event is ignored (label-only re-hold is ownerless, not expired)", () => {
    const old = rec(1, T0);
    const since = T0 + 10 * 3600000;
    assert.equal(holdStatus([old], { now: since + 1000 }).expired, true); // without the label time: the old record releases the re-hold
    const s = holdStatus([old], { now: since + 1000, since });
    assert.equal(s.expired, false);
    assert.equal(s.ownerless, true);
    const fresh = rec(100, since + 5000);
    assert.equal(holdStatus([old, fresh], { now: since + 6000, since }).owner, "alice");
    assert.equal(holdStatus([old, fresh], { now: since + 6000, since }).expired, false);
  });
  it("latestLabeledAt takes the newest labeled time and holdEventsArgs needs a repo", () => {
    assert.equal(latestLabeledAt("2026-12-01T00:00:00Z\n2026-12-02T00:00:00Z\n"), Date.parse("2026-12-02T00:00:00Z"));
    assert.equal(latestLabeledAt(""), null);
    assert.equal(holdEventsArgs(5, null), null);
    assert.equal(holdEventsArgs(5, "o/r")[1], "repos/o/r/issues/5/events?per_page=100");
  });
  it("expiredHolds/releaseExpired/holdReport with a repo skip a record older than the label; a failing events read keeps the hold", async () => {
    const since = T0 + 10 * 3600000;
    const mk = (events) => (a) => {
      if (a[0] === "api") return events();
      return JSON.stringify({ comments: [rec(1, T0)] });
    };
    const gh = mk(() => new Date(since).toISOString());
    const now = since + 2 * 3600000;
    assert.deepEqual(expiredHolds([1], gh, { now }).map((h) => h.number), [1]); // no repo: legacy behaviour
    assert.deepEqual(expiredHolds([1], gh, { now, repo: "o/r" }), []);
    assert.deepEqual(releaseExpired([1], gh, { now, repo: "o/r" }), []);
    const rows = await holdReport([1], gh, { now, repo: "o/r" });
    assert.deepEqual(rows.map((r) => [r.expired, r.ownerless]), [[false, true]]);
    assert.deepEqual(expiredHolds([1], mk(() => { throw new Error("gh"); }), { now, repo: "o/r" }), []);
  });
  it("issue hold --repo reads the owner with `gh api user` (no -R) and records it in the FORGE:HOLD comment", () => {
    const dir = tmpDir("hold6843-");
    const log = join(dir, "gh.log");
    writeFileSync(join(dir, "gh"), `#!/bin/sh
echo "$@" >> "${log}"
case "$1" in api) case "$*" in *" -R "*) echo "unknown shorthand flag: 'R'" >&2; exit 1;; esac; echo operator;; esac\n`.replace("\\n", "\n"));
    chmodSync(join(dir, "gh"), 0o755);
    const cli = new URL("../forgedock.mjs", import.meta.url).pathname;
    const r = spawnSync(process.execPath, [cli, "issue", "hold", "9", "--repo", "o/r", "--reason", "why"], { encoding: "utf-8", timeout: 20000, cwd: dir, env: { ...process.env, NODE_OPTIONS: "", PATH: `${dir}:${process.env.PATH}` } });
    assert.equal(r.status, 0, r.stderr);
    const calls = readFileSync(log, "utf8");
    assert.match(calls, /^api user --jq \.login$/m);
    assert.match(calls, /issue comment 9 --body FORGE:HOLD \{"owner":"operator"/);
  });
});
