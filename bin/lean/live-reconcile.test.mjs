// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { reconcileLive, formatReconcileSummary, liveReleaseCommand, requiresCheck, checkIdsOf, hasHandOff, DEFAULT_MAX_CLOSE, UNVERIFIED_LABEL, UNVERIFIED_MARKER } from "./live-reconcile.mjs";
import { REMEDIATION_TRACKED_MARKER } from "./issuewatch-reconcile.mjs";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "../tests/_tmp.mjs";

const BOT = { author_association: "NONE", user: { login: "forgedock[bot]", type: "Bot" } };
const LIVE = "1111111111111111111111111111111111111111";
const FIX = "abcdef1234567890abcdef1234567890abcdef12";
const traj = { ...BOT, body: `<!-- FORGE:TRAJECTORY -->\n| Merge | merge commit | merged at ${FIX} |` };
const RELEASE_YAML = "version: 1\ndeploy:\n  live_release_command: ./live.sh\n";
const config = { env: [], timeoutS: 30, sweepDays: 30, enabled: true };

/**
 * A fake gh/git world. `ancestor` says whether the fix is in the live SHA; `liveOut` is the live-release command output (null: it fails);
 * `checks` the checks file on origin/main; `runs` maps a check command to its exit code.
 */
function world({ body = "Fix.", comments = [traj], labels = ["workflow:merged"], ancestor = true, liveOut = LIVE, checks = null, runs = {}, releaseYaml = RELEASE_YAML, headPrs = [{ number: 5, baseRefName: "staging", mergeCommit: { oid: FIX } }], events = [], closingPrs = [], numbers = null } = {}) {
  const w = { calls: [], comments: [], closed: [], edits: [], ran: [], state: "open", labels: [...labels], issueComments: [...comments] };
  w.io = {
    async rehearse(cmd) { w.ran.push(cmd); return liveOut == null ? { ok: false, output: "" } : { ok: true, output: `${liveOut}\n` }; },
    async gh(a) {
      w.calls.push(a);
      if (a[0] === "api" && /\/comments$/.test(a[1])) return w.issueComments.map((c) => JSON.stringify(c)).join("\n");
      if (a[0] === "api" && /\/events$/.test(a[1])) return events.map((e) => e.join("\t")).join("\n"); // #6973: [event, created_at, label] as merged-park's --jq prints them
      if (a[0] === "issue" && a[1] === "view") return JSON.stringify({ state: w.state.toUpperCase(), body, labels: w.labels.map((name) => ({ name })), closedByPullRequestsReferences: [] });
      if (a[0] === "api") return JSON.stringify({ number: 7, state: w.state, body, labels: w.labels.map((name) => ({ name })) });
      if (a[0] === "issue" && a[1] === "list" && a.includes("--label") && numbers) return JSON.stringify(a[a.indexOf("--label") + 1] === "workflow:merged" ? numbers.map((number) => ({ number })) : []);
      if (a[0] === "issue" && a[1] === "list" && a.includes("--label")) return JSON.stringify(w.state === "open" && w.labels.includes(a[a.indexOf("--label") + 1]) ? [{ number: 7 }] : []);
      if (a[0] === "issue" && a[1] === "list") return JSON.stringify([{ number: 90, body: "<!-- FORGE:POSTDEPLOY_ROLLUP: x -->\n- [ ] `R1` — post-deploy: [check:smoke] #7" }]);
      if (a[0] === "issue" && a[1] === "comment") { const b = a[a.indexOf("--body") + 1]; w.comments.push(b); w.issueComments.push({ ...BOT, body: b }); return ""; }
      if (a[0] === "issue" && a[1] === "close") { w.closed.push(a[2]); w.state = "closed"; return ""; }
      if (a[0] === "issue" && a[1] === "edit") {
        w.edits.push(a.slice(3).filter((x) => x !== "-R" && x !== "o/r"));
        const add = a.indexOf("--add-label"), rm = a.indexOf("--remove-label");
        if (add > 0) w.labels.push(a[add + 1]);
        if (rm > 0) w.labels = w.labels.filter((l) => l !== a[rm + 1]);
        return "";
      }
      if (a[0] === "label") return "";
      if (a[0] === "pr" && a.includes("--head")) return JSON.stringify(headPrs); // #6680: the issue's own merged PRs
      if (a[0] === "pr" && a[1] === "list" && a.includes("--search")) return JSON.stringify(closingPrs);
      if (a[0] === "pr") return "[]";
      throw new Error(`unexpected gh ${a.join(" ")}`);
    },
    async git(a) {
      w.calls.push(["git", ...a]);
      if (a[0] === "show" && a[1] === "origin/main:.forge/release.yaml") { if (releaseYaml == null) throw new Error("no file"); return releaseYaml; }
      if (a[0] === "show" && a[1] === "origin/main:forge.yaml") throw new Error("no file");
      if (a[0] === "show" && a[1] === "origin/main:.forge/post-deploy-checks.json") { if (!checks) throw new Error("no file"); return JSON.stringify(checks); }
      if (a[0] === "rev-parse") return "ok\n";
      if (a[0] === "merge-base") { if (typeof ancestor === "function" ? !ancestor(a[2]) : !ancestor) throw new Error("exit 1"); return ""; }
      throw new Error(`unexpected git ${a.join(" ")}`);
    },
  };
  w.spawn = async ({ run }) => { w.ran.push(run); return { code: runs[run] ?? 0, stdout: `out:${run}`, stderr: "", timedOut: false }; };
  return w;
}
const reconcile = (w, extra = {}) => reconcileLive({ repo: "o/r", io: w.io, cwd: "/nonexistent-5704", defaultBranch: "main", config, env: { PATH: "/bin" }, spawn: w.spawn, ...extra });

describe("live reconcile (#5704)", () => {
  it("main ahead of a failed deploy: the fix is not in the live SHA, so the issue stays open with awaiting-promotion", async () => {
    const w = world({ ancestor: false, checks: { smoke: "./smoke.sh" }, body: "- [ ] `R1` — post-deploy: [check:smoke]" });
    const r = await reconcile(w);
    assert.equal(r.live, LIVE);
    assert.deepEqual(r.rows.map((x) => x.outcome), ["awaiting-promotion"]);
    assert.deepEqual(w.closed, []);
    assert.deepEqual(w.comments, []);
    assert.ok(w.labels.includes("awaiting-promotion"));
    assert.ok(!w.ran.includes("./smoke.sh"), "no check runs before the fix is live");
    assert.ok(w.calls.some((c) => c[0] === "git" && c[1] === "merge-base" && c.includes(LIVE)), "ancestry is against the live SHA, not origin/main");
  });

  it("unknown live SHA is a no-op (fail closed): command fails, or no command configured", async () => {
    for (const w of [world({ liveOut: null }), world({ releaseYaml: null })]) {
      const r = await reconcile(w);
      assert.equal(r.live, null);
      assert.deepEqual(r.rows, []);
      assert.equal(w.calls.filter((c) => c[0] === "issue").length, 0);
      assert.match(formatReconcileSummary(r), /nothing reconciled/);
    }
  });

  it("#6680/#6849: the fix (FORGE:TRAJECTORY) is not on main: the label is evidence-backed even with no lane-branch PR", async () => {
    const w = world({ ancestor: false, headPrs: [], labels: ["workflow:merged", "awaiting-promotion"] });
    const r = await reconcile(w);
    assert.deepEqual(r.rows.map((x) => x.outcome), ["awaiting-promotion"]);
    assert.ok(w.labels.includes("awaiting-promotion"));
    assert.ok(w.edits.every((e) => !e.includes("needs-human")));
  });
  it("a check that fails after going live is never closed: post-deploy-failed added, awaiting-promotion removed, output commented", async () => {
    const w = world({ labels: ["workflow:merged", "awaiting-promotion"], checks: { smoke: "./smoke.sh" }, runs: { "./smoke.sh": 1 }, body: "- [ ] `R1` — post-deploy: [check:smoke]" });
    const r = await reconcile(w);
    assert.deepEqual(r.rows.map((x) => x.outcome), ["failed"]);
    assert.deepEqual(w.closed, []);
    assert.ok(w.labels.includes("post-deploy-failed") && !w.labels.includes("awaiting-promotion"));
    assert.equal(w.comments.length, 1);
    assert.match(w.comments[0], /verification failed[\s\S]*out:\.\/smoke\.sh/);
    assert.ok(!w.comments[0].includes("FORGE:VERIFIED"));
    // the next pass does not re-run or re-comment
    const again = await reconcile(w);
    assert.deepEqual(again.rows.map((x) => x.outcome), ["failed-earlier"]);
    assert.equal(w.comments.length, 1);
  });

  it("a passing run with a failing expect (positive evidence) is a fail, never a close", async () => {
    const w = world({ checks: { quiet: { run: "./no-alert.sh", expect: "./rule-loaded.sh" } }, runs: { "./rule-loaded.sh": 1 }, body: "[check:quiet]" });
    const r = await reconcile(w);
    assert.deepEqual(r.rows.map((x) => x.outcome), ["failed"]);
    assert.deepEqual(w.closed, []);
    assert.match(w.comments[0], /expect \(positive evidence\) failed/);
  });

  it("all checks pass: FORGE:VERIFIED <live sha> posted, the issue closed and the rollup line ticked; a rerun repeats nothing", async () => {
    const w = world({ labels: ["workflow:merged", "awaiting-promotion"], checks: { smoke: "./smoke.sh" }, body: "- [ ] `R1` — post-deploy: [check:smoke]" });
    const r = await reconcile(w);
    assert.deepEqual(r.rows.map((x) => x.outcome), ["verified"]);
    assert.deepEqual(w.closed, ["7"]);
    assert.equal(w.comments.length, 1);
    assert.ok(w.comments[0].startsWith(`<!-- FORGE:VERIFIED ${LIVE} -->`));
    assert.ok(!w.labels.includes("awaiting-promotion"));
    const bodies = w.edits.filter((e) => e[0] === "--body").map((e) => e[1]);
    assert.ok(bodies.some((b) => b.includes("- [x] `R1` — post-deploy: [check:smoke] #7") && b.includes("ROLLUP")), "rollup ticked");
    const again = await reconcile(w);
    assert.deepEqual(again.rows, []);
    assert.equal(w.comments.length, 1);
    assert.deepEqual(w.closed, ["7"]);
  });

  it("an open issue already carrying FORGE:VERIFIED for the live SHA is closed without a second marker or check run", async () => {
    const w = world({ comments: [traj, { ...BOT, body: `<!-- FORGE:VERIFIED ${LIVE} -->` }], checks: { smoke: "./smoke.sh" }, body: "[check:smoke]" });
    const r = await reconcile(w);
    assert.deepEqual(r.rows.map((x) => x.outcome), ["verified"]);
    assert.equal(w.comments.length, 0);
    assert.ok(!w.ran.includes("./smoke.sh"));
    assert.deepEqual(w.closed, ["7"]);
  });

  it("orphan: no checks and no hand-off closes once live with a note; a remediation-only TRACKED note is not a hand-off", async () => {
    for (const comments of [[traj], [traj, { ...BOT, body: `${REMEDIATION_TRACKED_MARKER}\n## Merged by remediation` }]]) {
      const w = world({ comments });
      const r = await reconcile(w);
      assert.deepEqual(r.rows.map((x) => x.outcome), ["verified"]);
      assert.match(w.comments[0], /No post-deploy checks and no hand-off/);
      assert.deepEqual(w.closed, ["7"]);
    }
  });

  it("a FORGE:TRACKED hand-off with no checks stays open", async () => {
    const w = world({ comments: [traj, { ...BOT, body: "<!-- FORGE:TRACKED -->\n## Left open: partial" }] });
    const r = await reconcile(w);
    assert.deepEqual(r.rows.map((x) => x.outcome), ["tracked"]);
    assert.deepEqual(w.closed, []);
    assert.deepEqual(w.comments, []);
  });

  it("a windowed check leaves the issue open under the monitoring label", async () => {
    const w = world({ checks: { soak: { run: "./soak.sh", for: "7d" } }, body: "[check:soak]" });
    const r = await reconcile(w);
    assert.deepEqual(r.rows.map((x) => x.outcome), ["monitoring"]);
    assert.deepEqual(w.closed, []);
    assert.ok(w.labels.includes("post-deploy-monitoring"));
  });

  it("an unresolvable fix commit is skipped and reported; a named check missing from the file is not closed", async () => {
    const w = world({ comments: [], headPrs: [] }); // #6973: no TRAJECTORY, no closing PR and no merged lane-branch PR
    assert.deepEqual((await reconcile(w)).rows.map((x) => x.outcome), ["unresolved"]);
    const m = world({ body: "[check:ghost]", checks: { smoke: "./s" } });
    assert.deepEqual((await reconcile(m)).rows.map((x) => x.outcome), ["missing-check"]);
    assert.deepEqual(m.closed, []);
  });

  it("dry run writes nothing", async () => {
    const w = world({ checks: { smoke: "./smoke.sh" }, body: "[check:smoke]" });
    const r = await reconcile(w, { dryRun: true });
    assert.deepEqual(r.rows.map((x) => x.outcome), ["verified"]);
    assert.equal(w.calls.filter((c) => c[0] === "issue" && ["comment", "close", "edit"].includes(c[1])).length, 0);
  });

  it("helpers: live command from release.yaml, check ids, hand-off, summary", async () => {
    assert.equal(await liveReleaseCommand({ io: world().io, cwd: "/nonexistent-5704", defaultBranch: "main" }), "./live.sh");
    assert.deepEqual(checkIdsOf("[check:a] x [check:b] [check:a]"), ["a", "b"]);
    assert.equal(hasHandOff([{ body: "<!-- FORGE:TRACKED -->" }]), true);
    assert.equal(hasHandOff([{ body: REMEDIATION_TRACKED_MARKER }]), false);
    assert.equal(formatReconcileSummary({ live: LIVE, rows: [{ outcome: "verified" }, { outcome: "awaiting-promotion" }] }), "live reconcile at 111111111111: verified and closed 1, awaiting promotion 1");
  });
});

describe("#6973 a lane-merged issue left open closes once live and verified", () => {
  const awaiting = { ...BOT, body: `<!-- FORGE:AWAITING_RELEASE -->\n## Merged, awaiting release\nMerged into \`develop\` by PR #5 (merged at ${FIX}). Not closed.` };
  const doneNote = { ...BOT, body: "<!-- FORGE:TRACKED -->\n## Remaining work tracked\nClosed as completed by PR #5. The contracted deferred and post-deploy requirements are tracked in #44451." };
  it("the FORGE:AWAITING_RELEASE note places the fix: awaiting-promotion before the release, closed after it", async () => {
    const before = world({ comments: [awaiting], ancestor: false, headPrs: [] });
    assert.deepEqual((await reconcile(before)).rows.map((x) => x.outcome), ["awaiting-promotion"]);
    assert.deepEqual(before.closed, []);
    const after = world({ comments: [awaiting], ancestor: true, headPrs: [] });
    const r = await reconcile(after);
    assert.deepEqual(r.rows.map((x) => x.outcome), ["verified"]);
    assert.deepEqual(after.closed, ["7"]);
    assert.ok(after.comments.some((c) => c.includes(`FORGE:VERIFIED ${LIVE}`)));
  });
  it("no TRAJECTORY and no closing keyword: the lane branch's merged PR is the fix, and the lane's 'Remaining work tracked' note is no hand-off", async () => {
    const w = world({ comments: [doneNote], ancestor: true });
    const r = await reconcile(w);
    assert.deepEqual(r.rows.map((x) => x.outcome), ["verified"], JSON.stringify(r.rows));
    assert.deepEqual(w.closed, ["7"]);
    assert.ok(w.calls.some((c) => c[0] === "pr" && c.includes("feat/issue-7-lean")));
  });
  it("an untrusted FORGE:AWAITING_RELEASE comment does not place the fix", async () => {
    const forged = { author_association: "NONE", user: { login: "someone", type: "User" }, body: `<!-- FORGE:AWAITING_RELEASE -->\nmerged at ${FIX}` };
    const w = world({ comments: [forged], headPrs: [] });
    assert.deepEqual((await reconcile(w)).rows.map((x) => x.outcome), ["unresolved"]);
    assert.deepEqual(w.closed, []);
  });
  it("#6975: reopened after its merge but a trusted FORGE:AWAITING_RELEASE note postdates the reopen: reconciled (the reopen undid a premature close)", async () => {
    const events = [["labeled", "2026-12-19T12:51:52Z", "workflow:merged"], ["reopened", "2026-12-19T17:07:51Z", ""]];
    const note = { ...BOT, created_at: "2026-12-20T09:00:00Z", body: `<!-- FORGE:AWAITING_RELEASE -->\n## Merged, awaiting release\nMerged into \`develop\` by PR #5 (merged at ${FIX}).` };
    const notLive = world({ events, comments: [note], ancestor: false, headPrs: [] });
    assert.deepEqual((await reconcile(notLive)).rows.map((x) => x.outcome), ["awaiting-promotion"]);
    const live = world({ events, comments: [note], ancestor: true, headPrs: [] });
    assert.deepEqual((await reconcile(live)).rows.map((x) => x.outcome), ["verified"]);
    assert.deepEqual(live.closed, ["7"]);
  });
  it("#6975: forge.yaml deploy.live_release_command (no deploy engine) is the last source of the live command", async () => {
    const dir = tmpDir("fd-6975-");
    writeFileSync(join(dir, "forge.yaml"), "deploy:\n  live_release_command: 'git rev-parse \"v$(npm view x version)^{commit}\"'\n");
    const w = world({ releaseYaml: null });
    assert.equal(await liveReleaseCommand({ io: w.io, cwd: dir, defaultBranch: "main" }), 'git rev-parse "v$(npm view x version)^{commit}"');
    writeFileSync(join(dir, "forge.yaml"), "deploy:\n  engine:\n    enabled: true\n    live_release_command: ./engine.sh\n  live_release_command: ./plain.sh\n");
    assert.equal(await liveReleaseCommand({ io: w.io, cwd: dir, defaultBranch: "main" }), "./engine.sh", "the deploy engine's command wins");
    writeFileSync(join(dir, "forge.yaml"), "branches:\n  default: main\n");
    assert.equal(await liveReleaseCommand({ io: w.io, cwd: dir, defaultBranch: "main" }), null);
  });
  it("an issue reopened after its merge is new work: skipped with no fix lookup, no label, no comment, no close", async () => {
    const events = [["labeled", "2026-12-09T01:40:47Z", "workflow:merged"], ["reopened", "2026-12-19T10:34:23Z", ""]];
    for (const dryRun of [false, true]) {
      const w = world({ events, ancestor: true });
      const r = await reconcile(w, { dryRun });
      assert.deepEqual(r.rows.map((x) => x.outcome), ["reopened"]);
      assert.deepEqual([w.closed, w.comments, w.edits], [[], [], []]);
      assert.ok(!w.calls.some((c) => c[0] === "pr" && c[1] === "list"), "no fix lookup for a reopened issue");
      assert.match(formatReconcileSummary(r), /reopened after merge \(skipped\) 1/);
    }
  });
  it("merged again after the reopen (a newer workflow:merged label) is reconciled as usual", async () => {
    const events = [["labeled", "2026-12-09T01:40:47Z", "workflow:merged"], ["reopened", "2026-12-10T00:00:00Z", ""], ["labeled", "2026-12-11T00:00:00Z", "workflow:merged"]];
    const w = world({ events, ancestor: true });
    assert.deepEqual((await reconcile(w)).rows.map((x) => x.outcome), ["verified"]);
    assert.deepEqual(w.closed, ["7"]);
  });
  it("the newest merge is the fix: a later closing PR not yet live keeps the issue open even though the first fix is live", async () => {
    const NEW = "9999999999999999999999999999999999999999";
    const old = { ...traj, created_at: "2026-12-09T01:41:00Z" };
    const w = world({ comments: [old], headPrs: [], closingPrs: [{ number: 44969, title: "fix", body: "Closes #7", mergedAt: "2026-12-19T10:40:00Z", mergeCommit: { oid: NEW } }], ancestor: (sha) => sha !== NEW });
    const r = await reconcile(w);
    assert.deepEqual(r.rows.map((x) => x.outcome), ["awaiting-promotion"], JSON.stringify(r.rows));
    assert.match(r.rows[0].detail, /fix 999999999999 is not in live/);
    assert.deepEqual(w.closed, []);
    // and an older closing PR loses to the newer TRAJECTORY comment
    const w2 = world({ comments: [{ ...traj, created_at: "2026-12-19T10:40:00Z" }], headPrs: [], closingPrs: [{ number: 3, body: "Fixes #7", mergedAt: "2026-12-01T00:00:00Z", mergeCommit: { oid: NEW } }], ancestor: (sha) => sha !== NEW });
    assert.deepEqual((await reconcile(w2)).rows.map((x) => x.outcome), ["verified"]);
  });
  it("#6977: a forge:hold issue whose fix is live and that names no check is neither commented, labelled nor closed (dry run too)", async () => {
    for (const dryRun of [false, true]) {
      const w = world({ labels: ["workflow:merged", "forge:hold"], ancestor: true });
      const r = await reconcile(w, { dryRun });
      assert.deepEqual(r.rows.map((x) => x.outcome), ["held"]);
      assert.deepEqual([w.closed, w.comments, w.edits], [[], [], []]);
      assert.ok(!w.calls.some((c) => c[0] === "git" && c[1] === "merge-base"), "no ancestry check for a held issue");
      assert.match(formatReconcileSummary(r), /held \(forge:hold, skipped\) 1/);
    }
  });
  it("#6977: held and not yet live: no awaiting-promotion label either; workflow:merged-unverified is held the same way", async () => {
    for (const labels of [["workflow:merged", "forge:hold"], ["workflow:merged-unverified", "forge:hold", "awaiting-promotion"]]) {
      const w = world({ labels, ancestor: false });
      assert.deepEqual((await reconcile(w)).rows.map((x) => x.outcome), ["held"]);
      assert.deepEqual([w.closed, w.comments, w.edits], [[], [], []]);
    }
  });
  it("#6977: a hold that appears between the first read and the fresh read still stops the close", async () => {
    const w = world({ ancestor: true });
    const gh = w.io.gh;
    w.io.gh = async (a) => (a[0] === "api" && /issues\/7$/.test(a[1]) ? JSON.stringify({ number: 7, state: "open", body: "Fix.", labels: [{ name: "workflow:merged" }, { name: "forge:hold" }] }) : gh(a));
    assert.deepEqual((await reconcile(w)).rows.map((x) => x.outcome), ["held"]);
    assert.deepEqual([w.closed, w.comments, w.edits], [[], [], []]);
  });
  it("#6977: held issues do not use the close budget: the unheld ones still close up to the cap", async () => {
    const w = world({ numbers: [7, 8, 9] });
    const gh = w.io.gh;
    w.io.gh = async (a) => (a[0] === "issue" && a[1] === "view" && a[2] === "8" ? JSON.stringify({ state: "OPEN", body: "Fix.", labels: [{ name: "workflow:merged" }, { name: "forge:hold" }], closedByPullRequestsReferences: [] }) : gh(a));
    const r = await reconcile(w, { maxClose: 2 });
    assert.deepEqual(r.rows.map((x) => [x.issue, x.outcome]), [[7, "verified"], [8, "held"], [9, "verified"]]);
    assert.deepEqual(w.closed, ["7", "9"]);
  });
  it("one run closes at most maxClose issues; the rest are reported capped for the next run (dry run counts the same)", async () => {
    const w = world({ numbers: [7, 8, 9] });
    const r = await reconcile(w, { maxClose: 2 });
    assert.deepEqual(r.rows.map((x) => [x.issue, x.outcome]), [[7, "verified"], [8, "verified"], [9, "capped"]]);
    assert.equal(w.closed.length, 2);
    assert.match(r.rows[2].detail, /close cap \(2 per run\)/);
    assert.match(formatReconcileSummary(r), /verified and closed 2, .*over the close cap \(next run\) 1/);
    const d = world({ numbers: [7, 8, 9] });
    assert.deepEqual((await reconcile(d, { maxClose: 1, dryRun: true })).rows.map((x) => x.outcome), ["verified", "capped", "capped"]);
    assert.deepEqual(d.closed, []);
    assert.equal(DEFAULT_MAX_CLOSE, 10);
  });
  it("hasHandOff: 'Remaining work tracked' and 'Closed as partial' are not hand-offs; a 'Left open' note still is", () => {
    assert.equal(hasHandOff([doneNote]), false);
    assert.equal(hasHandOff([{ body: "<!-- FORGE:TRACKED -->\n## Closed as partial\nClosed as completed by PR #5; carried forward in #9." }]), false);
    assert.equal(hasHandOff([{ body: "<!-- FORGE:TRACKED -->\n## Left open: partial\nMerged by PR #5" }]), true);
  });
});

describe("deploy.close_requires_check: no close without a passing check", () => {
  const ON = `${RELEASE_YAML}  close_requires_check: true\n`;
  const writes = (w) => w.calls.filter((c) => c[0] === "label" || (c[0] === "issue" && ["comment", "close", "edit"].includes(c[1])));

  it("live fix, no check: never closed; workflow:merged-unverified and one comment, workflow:merged kept; a second pass writes nothing", async () => {
    const w = world({ releaseYaml: ON });
    const r = await reconcile(w);
    assert.deepEqual(r.rows.map((x) => x.outcome), ["unverified"]);
    assert.deepEqual(w.closed, []);
    assert.deepEqual(w.labels, ["workflow:merged", UNVERIFIED_LABEL]);
    assert.equal(w.comments.length, 1);
    assert.ok(w.comments[0].startsWith(`<!-- ${UNVERIFIED_MARKER} ${FIX} -->`));
    assert.ok(!w.comments[0].includes("FORGE:VERIFIED"));
    assert.match(formatReconcileSummary(r), /live, not verified \(left open\) 1/);
    const before = writes(w).length;
    assert.deepEqual((await reconcile(w)).rows.map((x) => x.outcome), ["unverified"]);
    assert.equal(writes(w).length, before);
    w.labels = ["workflow:merged"]; // a person took the label off: the note for this fix stops a re-mark, and it still does not close
    assert.deepEqual((await reconcile(w)).rows.map((x) => x.outcome), ["unverified"]);
    assert.equal(writes(w).length, before);
    assert.deepEqual(w.closed, []);
  });

  it("off (absent or false): the same issue closes as before and is never marked", async () => {
    for (const releaseYaml of [RELEASE_YAML, `${RELEASE_YAML}  close_requires_check: false\n`]) {
      const w = world({ releaseYaml });
      assert.deepEqual((await reconcile(w)).rows.map((x) => x.outcome), ["verified"]);
      assert.deepEqual(w.closed, ["7"]);
      assert.ok(!w.labels.includes(UNVERIFIED_LABEL));
    }
  });

  it("a FORGE:VERIFIED note left by an ungated pass is not a check", async () => {
    const old = { ...BOT, body: `<!-- FORGE:VERIFIED ${LIVE} -->\n## Live and verified\nNo post-deploy checks and no hand-off: closed once the fix is live.` };
    const w = world({ releaseYaml: ON, comments: [traj, old] });
    assert.deepEqual((await reconcile(w)).rows.map((x) => x.outcome), ["unverified"]);
    const failing = world({ releaseYaml: ON, comments: [traj, old], checks: { smoke: "./smoke.sh" }, runs: { "./smoke.sh": 1 }, body: "[check:smoke]" });
    assert.deepEqual((await reconcile(failing)).rows.map((x) => x.outcome), ["failed"]);
    assert.deepEqual([w.closed, failing.closed], [[], []]);
  });

  it("only a passing check closes: failing, missing, windowed, handed-off, held and not-yet-live issues stay open", async () => {
    const cases = [
      [{ body: "[check:smoke]", checks: { smoke: "./smoke.sh" }, runs: { "./smoke.sh": 1 } }, "failed"],
      [{ body: "[check:ghost]", checks: { smoke: "./smoke.sh" } }, "missing-check"],
      [{ body: "[check:soak]", checks: { soak: { run: "./soak.sh", for: "7d" } } }, "monitoring"],
      [{ comments: [traj, { ...BOT, body: "<!-- FORGE:TRACKED -->\n## Left open: partial" }] }, "tracked"],
      [{ labels: ["workflow:merged", "forge:hold"] }, "held"],
      [{ ancestor: false }, "awaiting-promotion"],
    ];
    for (const [opts, outcome] of cases) {
      const w = world({ releaseYaml: ON, ...opts });
      assert.deepEqual((await reconcile(w)).rows.map((x) => x.outcome), [outcome]);
      assert.deepEqual(w.closed, [], outcome);
      assert.ok(!w.labels.includes(UNVERIFIED_LABEL), outcome);
    }
  });

  it("a marked issue that later names a passing check closes with the check on record and loses the label", async () => {
    const w = world({ releaseYaml: ON, labels: ["workflow:merged", UNVERIFIED_LABEL], checks: { smoke: "./smoke.sh" }, body: "[check:smoke]" });
    assert.deepEqual((await reconcile(w)).rows.map((x) => x.outcome), ["verified"]);
    assert.deepEqual(w.closed, ["7"]);
    assert.ok(w.ran.includes("./smoke.sh"));
    assert.match(w.comments[0], /`smoke` passed against the live release/);
    assert.ok(!w.labels.includes(UNVERIFIED_LABEL));
    w.state = "open"; // the close failed after its comment: the check runs again, the comment is not repeated
    w.ran.length = 0;
    await reconcile(w);
    assert.ok(w.ran.includes("./smoke.sh"));
    assert.equal(w.comments.length, 1);
  });

  it("a label that cannot be added is an error row with no comment, retried next pass; it is created when missing", async () => {
    const w = world({ releaseYaml: ON });
    const gh = w.io.gh;
    let created = false, allow = false;
    w.io.gh = async (a) => {
      if (a[0] === "label") { created = allow; return ""; }
      if (a.includes("--add-label") && a.includes(UNVERIFIED_LABEL) && !created) throw new Error("label not found");
      return gh(a);
    };
    assert.deepEqual((await reconcile(w)).rows.map((x) => x.outcome), ["error"]);
    assert.deepEqual([w.closed, w.comments], [[], []]);
    allow = true;
    assert.deepEqual((await reconcile(w)).rows.map((x) => x.outcome), ["unverified"]);
    assert.ok(w.labels.includes(UNVERIFIED_LABEL));
  });

  it("dry run writes nothing; new marks are capped per run and none of them closes", async () => {
    const d = world({ releaseYaml: ON });
    assert.deepEqual((await reconcile(d, { dryRun: true })).rows.map((x) => x.outcome), ["unverified"]);
    assert.deepEqual(writes(d), []);
    const w = world({ releaseYaml: ON, numbers: [7, 8, 9] });
    assert.deepEqual((await reconcile(w, { maxClose: 2, dryRun: true })).rows.map((x) => x.outcome), ["unverified", "unverified", "capped"]);
    assert.deepEqual(w.closed, []);
  });

  it("requiresCheck: release.yaml or forge.yaml turns it on; a mistyped value or broken YAML that sets it is on", async () => {
    const dir = tmpDir("fd-closecheck-");
    const read = (releaseYaml, forge = "branches:\n  default: main\n") => { writeFileSync(join(dir, "forge.yaml"), forge); return requiresCheck({ io: world({ releaseYaml }).io, cwd: dir, defaultBranch: "main" }); };
    assert.equal(await read(RELEASE_YAML), false);
    assert.equal(await read(null), false);
    assert.equal(await read(ON), true);
    assert.equal(await read(`${RELEASE_YAML}  close_requires_check: yes\n`), true);
    assert.equal(await read(RELEASE_YAML, "deploy:\n  close_requires_check: true\n"), true);
    assert.equal(await read(RELEASE_YAML, "deploy:\n  engine:\n    close_requires_check: true\n"), true);
    assert.equal(await read(RELEASE_YAML, "deploy:\n  close_requires_check: false\n"), false);
    assert.equal(await read(RELEASE_YAML, "a: [\ndeploy:\n  close_requires_check: true\n"), true);
  });
});
