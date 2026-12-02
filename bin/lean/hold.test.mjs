// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6426: forge:hold is skipped by every intake path, in every mode, and documented where operators look.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { HOLD_LABEL, HOLD_DESCRIPTION, isHeld, heldReason, closingRefs, staleHolds, prCreateRefs, releaseHeld } from "./hold.mjs";
import { parityMiss } from "./issuewatch.mjs";
import { parseSelected } from "./reconcile.mjs";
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
  });
  it("banner and /issue document --hold", () => {
    assert.match(read("../hooks/session-start.mjs"), /\/issue --hold/);
    assert.match(read("../../commands/issue.md"), /`--hold`/);
  });
  it("R7 R8: forgedock issue hold|release|pr-check exists", () => {
    const cli = read("../forgedock.mjs");
    assert.match(cli, /case "issue":/);
    assert.match(cli, /--add-label" : "--remove-label", HOLD_LABEL/);
    assert.match(cli, /case "issue":[\s\S]*pr-check[\s\S]*closingRefs/); // R8: a PR linking a held issue releases it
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
  it("R8: a session's `gh pr create` that closes a held issue releases the hold; other commands and unheld issues do nothing", () => {
    assert.deepEqual(prCreateRefs('gh pr create --title t --body "Closes #7"'), [7]);
    assert.deepEqual(prCreateRefs('echo "Closes #7"'), []);
    const calls = [];
    const gh = (a) => { calls.push(a.join(" ")); return a[1] === "view" ? JSON.stringify({ labels: a[2] === "7" ? [{ name: HOLD_LABEL }] : [] }) : ""; };
    assert.deepEqual(releaseHeld([7, 8], gh), [7]);
    assert.ok(calls.includes(`issue edit 7 --remove-label ${HOLD_LABEL}`));
    assert.ok(!calls.some((c) => c.startsWith("issue edit 8")));
    assert.deepEqual(releaseHeld([7], () => { throw new Error("gh down"); }), []); // fail open
    assert.match(read("../hooks/pre-tool-use.mjs"), /prCreateRefs\(command\)/);
  });
});
