// #6400: lifecycle of the dispatcher's `kept for adopt` suspend marker on FORGE:STATE.
export const KEPT_MARKER_TTL_MS = 6 * 3600000;

/** True when a `kept for adopt` marker no longer binds: written by the lane's own batch (its own (re)launch satisfies it) or older than the TTL. Held/paused markers never are. */
export function keptMarkerSatisfied(marker, { batchId = null, now = Date.now(), ttlMs = KEPT_MARKER_TTL_MS } = {}) {
  if (!marker || marker.reason !== "kept for adopt") return false;
  if (batchId && marker.batch === batchId) return true;
  const at = Date.parse(marker.at);
  return Number.isFinite(at) && now - at > ttlMs;
}

/** The state a lease write persists: `snapshot` (the lane's start-of-run copy) without any suspend/parked, plus the marker of `current` (the issue's live state) unless it is satisfied. A marker cleared from the issue is never resurrected. */
export function mergeLiveMarker(snapshot, current, opts = {}) {
  const { suspend: _s, parked: _p, ...rest } = snapshot ?? {};
  if (!current?.suspend || keptMarkerSatisfied(current.suspend, opts)) return rest;
  return { ...rest, suspend: current.suspend, ...(current.parked ? { parked: current.parked } : {}) };
}
