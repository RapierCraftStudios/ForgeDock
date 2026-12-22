---
issue: 6996
status: fresh
anchor: bin/lean/orchestrate.mjs
created: 2026-12-22
---

# 6996: an operator hold stops a running lane at its next step

- **Decision:** `--hold` on an issue whose lane is running writes the `suspend: held` marker on its FORGE:STATE (`refreshHeld`), as it already did for sandboxes kept for adopt. The lane checks it before each builder session and before filing sub-issues (`heldStop` in `lean.mjs`), as well as before push and merge (`suspensionGuard`, #6008).
- **Stopping:** the lane ends `deferred` / `lane.suspended`. Its exit checkpoint may still push to the lane branch, so no work is lost. It keeps its lease until it stops. The dispatcher records a `hold` row: no deferral, breaker count or recovery is spent.
- **Release:** `--release` clears the marker, and marker writes are ordered per issue. Marked issues are saved in the batch state (`heldMarks`), so a resumed batch clears the marker before it relaunches the lane. While a held lane runs the marker is checked again every 5 minutes, because a concurrent FORGE:STATE write can drop it.
- **Failed clear (#7005):** a mark is forgotten only when its clear succeeded. A failed clear, or a lane that stops at a leftover marker, puts the issue back with a wait (30 s, doubling) and a `hold-alert` row. After `HOLD_CLEAR_MAX` (5) failures in a row the issue is parked as `held` with the error; a new `--hold`/`--release` or a `--resume` tries again.
- **Unchanged:** `--pause` lets running lanes continue. `--stop` ends a running lane at once. A session already under way is not interrupted by a hold.
- **Why:** a hold that landed after the claim (AlterLab#45240) only logged a row, and the lane went on.
