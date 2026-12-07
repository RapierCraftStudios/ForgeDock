// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// #6525 R6: the hold never closes or edits the tracker, and resumes by itself once no open issue carries the label.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { stagingRedHold } from "./staging-red-hold.mjs";

describe("#6525 staging-red hold: read-only, auto-resume", () => {
  it("only ever runs `gh issue list`: never close/edit/comment on the tracker; resumes when the list is empty", async () => {
    const calls = []; let open = true;
    const gh = async (a) => { calls.push(a); return JSON.stringify(open ? [{ number: 5, url: "u" }] : []); };
    const args = { gh, repo: "o/r", label: "staging-red" };
    assert.equal((await stagingRedHold(args)).held, true);
    open = false; // closed by its owner (the next green CI), not by the engine
    assert.equal((await stagingRedHold(args)).held, false);
    assert.ok(calls.every((a) => a[0] === "issue" && a[1] === "list"), JSON.stringify(calls));
  });
});
