// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * One account ranking for every picker (pool router and lane rotator) over an account rotator's usage files: `live.<n>`
 * (`<5h %> <5h reset s> <weekly %> <weekly reset s> [updated s]`, written by the status line) and `used.<n>`
 * (`<percent> <fetched s>`, the usage endpoint's highest meter). The file's mtime is NOT its age: the rotator stamps
 * it with the next due fetch, which can be in the future, so the fetch time is the second field.
 *
 * An account's use is the highest of its live 5-hour figure (window not yet reset), its live weekly figure (likewise)
 * and the polled figure (unless fetched before a reset that has since passed). Room = use below the ceiling. The pick
 * is the account with the most headroom on both windows (lowest use), then the latest-resetting weekly window wins
 * ties by holding more quota at risk, then the lowest number. A full account is blocked until the reset of the window
 * that is full; when that is unknown (a polled figure with no live window) it is re-checked after RECHECK_MS.
 */

/** A full account whose reset is unknown is tried again after this (ms). */
export const RECHECK_MS = 15 * 60000;
/** A live 5-hour sample older than this is unknown for that window (its weekly figure holds until its reset). */
export const LIVE_MAX_AGE_MS = 30 * 60000;
/** A polled figure older than this is unknown. */
export const POLLED_MAX_AGE_MS = 30 * 60000;

/** `live.<n>` text as numbers (ms), or null when malformed. */
export function parseLiveLine(text) {
  const f = String(text ?? "").trim().split(/\s+/).map(Number);
  if (f.length < 4 || !f.slice(0, 4).every(Number.isFinite)) return null;
  return { fiveHourPct: f[0], fiveHourResetMs: f[1] * 1000, weeklyPct: f[2], weeklyResetMs: f[3] * 1000, updatedMs: Number.isFinite(f[4]) && f[4] > 0 ? f[4] * 1000 : 0 };
}

/** `used.<n>` text: `{pct, atMs}` (atMs null when the line has no fetch time), or null when malformed. */
export function parseUsedLine(text) {
  const f = String(text ?? "").trim().split(/\s+/).map(Number);
  if (!Number.isFinite(f[0]) || f[0] < 0) return null;
  return { pct: f[0], atMs: Number.isFinite(f[1]) && f[1] > 0 ? f[1] * 1000 : null };
}

/**
 * One account's state. `live` from parseLiveLine (or null), `polled` `{pct, atMs}` (or null).
 * @returns {{n, use: number|null, five: number|null, week: number|null, polled: boolean, room: boolean, known: boolean, until: number|null, weekResetMs: number|null}}
 */
export function accountState({ n, live = null, polled = null, now, ceilingPct = 95 }) {
  const fiveActive = live && live.fiveHourResetMs > now && !(live.updatedMs > 0 && now - live.updatedMs > LIVE_MAX_AGE_MS);
  const five = fiveActive ? live.fiveHourPct : null;
  const week = live && live.weeklyResetMs > now ? live.weeklyPct : null;
  const lastReset = live ? Math.max(...[live.fiveHourResetMs, live.weeklyResetMs].filter((r) => r <= now), 0) : 0;
  const pollOk = polled && Number.isFinite(polled.pct) && Number.isFinite(polled.atMs) && polled.atMs <= now + 60000 && now - polled.atMs <= POLLED_MAX_AGE_MS && polled.atMs >= lastReset;
  const figures = [five, week, pollOk ? polled.pct : null].filter((x) => x !== null && Number.isFinite(x));
  const use = figures.length ? Math.max(...figures) : null;
  const room = use === null || use < ceilingPct;
  let until = null;
  if (!room) {
    const r = [];
    if (week !== null && week >= ceilingPct) r.push(live.weeklyResetMs); // weekly-capped: its own reset, however far
    if (five !== null && five >= ceilingPct) r.push(live.fiveHourResetMs);
    until = r.length ? Math.max(...r) : now + RECHECK_MS; // only the polled figure says full: look again soon
  }
  return { n, use, five, week, polled: Boolean(pollOk), room, known: five !== null || Boolean(pollOk), until, weekResetMs: week !== null ? live.weeklyResetMs : null };
}

/** Accounts with room, best first: a current 5-hour figure (`known`) by use (lowest first, latest weekly reset on ties, then lowest n), then the rest by use. */
export function rankAccounts(states) {
  const room = states.filter((s) => s.room);
  const known = room.filter((s) => s.known).sort((a, b) => a.use - b.use || (b.weekResetMs ?? 0) - (a.weekResetMs ?? 0) || a.n - b.n);
  const unknown = room.filter((s) => !s.known).sort((a, b) => (a.use ?? 0) - (b.use ?? 0) || a.n - b.n);
  return [...known, ...unknown];
}

/** Earliest time a full account regains room (ms), or null when none is blocked. */
export function earliestUntil(states, now) {
  const u = states.filter((s) => !s.room && Number.isFinite(s.until)).map((s) => Math.max(s.until, now));
  return u.length ? Math.min(...u) : null;
}
