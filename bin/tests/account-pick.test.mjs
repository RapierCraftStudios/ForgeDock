// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
// One account ranking for the pool router and the lane rotator: most headroom on both the 5-hour and weekly windows.
import { test } from "node:test";
import assert from "node:assert/strict";
import { accountState, rankAccounts, earliestUntil, parseUsedLine, RECHECK_MS } from "../pool/account-pick.mjs";

const NOW = Date.parse("2026-12-15T00:00:00Z"), H = 3600000;
const live = (p5, r5, p7, r7, upd = NOW - 60000) => ({ fiveHourPct: p5, fiveHourResetMs: NOW + r5, weeklyPct: p7, weeklyResetMs: NOW + r7, updatedMs: upd });
const st = (n, l, polled = null, ceilingPct = 95) => accountState({ n, live: l, polled, now: NOW, ceilingPct });

test("the pick is the account with the most headroom on BOTH windows, not the lowest 5-hour figure", () => {
  const a = st(1, live(5, 2 * H, 90, 24 * H)); // 5h nearly empty but weekly almost gone
  const b = st(2, live(40, 2 * H, 20, 24 * H));
  assert.deepEqual(rankAccounts([a, b]).map((s) => s.n), [2, 1]);
});

test("a weekly-capped account is skipped and blocked until its weekly reset; the earliest reset over full accounts is returned", () => {
  const capped = st(1, live(0, 2 * H, 100, 30 * H)), fiveFull = st(2, live(97, 3 * H, 10, 90 * H));
  assert.equal(capped.room, false); assert.equal(capped.until, NOW + 30 * H);
  assert.equal(fiveFull.room, false); assert.equal(fiveFull.until, NOW + 3 * H);
  assert.deepEqual(rankAccounts([capped, fiveFull]), []);
  assert.equal(earliestUntil([capped, fiveFull], NOW), NOW + 3 * H);
});

test("a polled figure fetched before a reset that has passed is ignored; full by the polled figure alone is re-checked soon, not at the weekly reset", () => {
  const l = live(99, -10 * 60000, 8, 6 * 24 * H, NOW - 5 * H); // 5h window reset 10 min ago; weekly 8%
  const old = st(5, l, { pct: 100, atMs: NOW - 20 * 60000 });   // fetched before that reset
  assert.equal(old.room, true, "the pre-reset 100% no longer counts");
  const fresh = st(5, live(10, 2 * H, 8, 6 * 24 * H), { pct: 100, atMs: NOW - 60000 });
  assert.equal(fresh.room, false); assert.equal(fresh.until, NOW + RECHECK_MS);
});

test("used.N carries its fetch time; a bare percent has none", () => {
  assert.deepEqual(parseUsedLine("24 1797310794"), { pct: 24, atMs: 1797310794000 });
  assert.deepEqual(parseUsedLine("100\n"), { pct: 100, atMs: null });
  assert.equal(parseUsedLine("x"), null);
});

test("an account with no current 5-hour figure ranks after the known ones; a custom ceiling applies to both windows", () => {
  const unknown = st(1, live(0, -H, 5, 24 * H)), known = st(2, live(60, H, 10, 24 * H));
  assert.deepEqual(rankAccounts([unknown, known]).map((s) => s.n), [2, 1]);
  assert.equal(st(3, live(10, H, 91, 24 * H), null, 90).room, false);
});
