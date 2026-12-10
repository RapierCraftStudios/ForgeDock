// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * `release.merge_blackout`: daily windows in which `forgedock release` never merges a release PR into the default branch (in repos where
 * any merge to main starts a production deploy). An auto-merge on GATE_PASS that lands in a window is held: the job waits until the window
 * ends, re-checks the gate on the then-current head and merges. Format: `"HH:MM-HH:MM <IANA zone>"` (zone default UTC), one string, a
 * comma-separated string, or a list. A window may wrap midnight (`"23:00-01:00 UTC"`). Pure functions; the clock is passed in.
 */
const WIN_RE = /^\s*(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})(?:\s+(\S+))?\s*$/;

/** One window spec -> `{start, end, tz, spec}` (minutes of the day), or throws a reason. */
export function parseWindow(spec) {
  const m = WIN_RE.exec(String(spec ?? ""));
  if (!m) throw new Error(`release.merge_blackout: ${JSON.stringify(spec)} is not "HH:MM-HH:MM <zone>"`);
  const [h1, m1, h2, m2] = m.slice(1, 5).map(Number);
  if (h1 > 23 || h2 > 23 || m1 > 59 || m2 > 59) throw new Error(`release.merge_blackout: ${JSON.stringify(spec)} has an invalid time`);
  if (h1 * 60 + m1 === h2 * 60 + m2) throw new Error(`release.merge_blackout: ${JSON.stringify(spec)} is an empty window (start equals end)`);
  const tz = m[5] ?? "UTC";
  try { new Intl.DateTimeFormat("en-GB", { timeZone: tz }); } catch { throw new Error(`release.merge_blackout: unknown time zone ${JSON.stringify(tz)}`); }
  return { start: h1 * 60 + m1, end: h2 * 60 + m2, tz, spec: String(spec).trim() };
}

/**
 * forge.yaml `release.merge_blackout` -> `{mergeBlackout: [window...]}`, or `{}` when unset. An invalid entry never throws (every command
 * reads this config) and never opens the window: it is kept as `mergeBlackoutError`, and the promotion merge refuses on it.
 */
export function mergeBlackoutKeys(r) {
  const raw = r?.merge_blackout;
  if (raw === undefined || raw === null || raw === "") return {};
  const list = (Array.isArray(raw) ? raw : String(raw).split(",")).map((x) => String(x).trim()).filter(Boolean);
  if (!list.length) return {};
  try { return { mergeBlackout: list.map(parseWindow) }; } catch (e) { return { mergeBlackout: [], mergeBlackoutError: e.message }; }
}

/** Minutes of the day (with seconds as a fraction) of `ms` in zone `tz`. */
function minuteOfDay(ms, tz) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  return Number(parts.hour) * 60 + Number(parts.minute) + Number(parts.second) / 60;
}

/**
 * The blackout window `now` falls in, if any. @returns `{spec, untilMs}` (the first moment merging is allowed again, past every
 * overlapping window) or null.
 */
export function inBlackout(windows = [], now = Date.now()) {
  let t = now, hit = null;
  for (let guard = 0; guard < 8; guard++) { // overlapping or adjacent windows: keep moving past each one
    const w = windows.find((x) => {
      const cur = minuteOfDay(t, x.tz);
      return x.start <= x.end ? cur >= x.start && cur < x.end : cur >= x.start || cur < x.end;
    });
    if (!w) break;
    const cur = minuteOfDay(t, w.tz);
    const left = (w.end - cur + 1440) % 1440 || 1440;
    t += Math.ceil(left * 60_000);
    hit ??= w.spec;
  }
  return hit ? { spec: hit, untilMs: t } : null;
}
