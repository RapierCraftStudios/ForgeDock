forge-stamp: issue=6568 contract=062737e4d148
### Approach
Runtime edges are tracked in a separate persisted map `rtDeps` and dropped by three paths, each re-checked every pass (GitHub reads throttled by `rtPollMs`).
### Changes
- bin/lean/orchestrate.mjs: `rtDeps`, `trackerLineTicked`, `satisfiedDepsOf`, `refreshRtEdges`, `dropRtEdge`.
- bin/lean/batch.mjs: `releaseIssues` records `edge-release`; `takeEdgeReleases`.
- bin/engine-cli.mjs: wires seams; release output mentions dropped edges.
- bin/lean/lean.mjs: dependency-open carries `depLine` from builder block `line`.
- bin/lean/parked.mjs: auto_clear wording.
- bin/lean/orchestrate-rtdeps.test.mjs: new tests; devdocs/decisions/6568-runtime-edge-release.md.
### Acceptance Criteria Status
- R1 ✅ orchestrate.mjs refreshRtEdges (lineTicked) ; R2 ✅ satisfiedDeps ; R3 ✅ batch.mjs releaseIssues/takeEdgeReleases + refreshRtEdges.
### Verification
- V1 node --test rtdeps, heldroot, add-edges, owned: pass; reconcile/cancel/parked-sweep/batch: pass. New test fails on base (R1-R3 tests red).
- checks CLI widened to the full suite; not run (host rules).
### Notes
No formatter configured. The builder block may carry an optional `line`; without it the tracker checkbox mentioning `#<dependent>` is used.

### Precheck failure
spec-markers job: only symbol-move-ts.test.sh failed (ts-morph absent on host, required by env flag); unrelated to this diff, recorded as an amendment. No code change.
