# #6568: runtime Depends on edges clear without the dependency closing

A runtime `Depends on` edge (added when a lane ends `dependency-open`) is kept in `rtDeps` (dependent -> {dependency: tracker line}), persisted in batch state.
`orchestrate.mjs` drops it when the tracker checkbox line is ticked (`trackerLineTicked`), a `FORGE:DEPENDENCY` "Dependency satisfied" comment on the dependent names it (`satisfiedDepsOf`), or `--release <batch> <issue>` was run (`batch.takeEdgeReleases`). A held dependent returns to pending. Reads fail open (the edge stays). Declared body edges are unchanged.
