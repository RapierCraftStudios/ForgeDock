# 6400: kept-for-adopt suspend marker lifecycle

- A `suspend: kept for adopt` marker no longer binds a lane when its own batch wrote it or it is older than 6h (`o.suspendTtlMs` overrides). Held/paused markers stay binding. See `bin/lean/suspend-marker.mjs`.
- `writeLease` takes `suspend`/`parked` from the issue's current state, never the start-of-lane snapshot, so a marker cleared from the issue is not re-written. The first write reuses the admission read.
