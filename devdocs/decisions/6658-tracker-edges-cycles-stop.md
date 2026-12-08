# 6658: tracking/epic references are not dependency edges; cycles are refused at `--add`; `--stop` ends a lane

- Decision: a `Child of` / `Depends on #T` target labelled `tracking` or `epic` is never an edge, a pulled-in prerequisite (`bin/lean/prereq.mjs`) or an open dependency (`openDependency` in `bin/engine/phases.mjs`). `--add` refuses an edge set that closes a cycle and names it. `forgedock orchestrate --stop <id> <issue>` holds the issue and ends its running lane, a remote sandbox included.
- Why: a tracker never closes, so an edge to it admitted it as a lane and built a cycle. `--hold` alone never stopped a running lane.
- Unchanged: `--hold` without `--stop` leaves a running lane running; `--cancel` still stops remote lanes only with `--stop-remote`.
