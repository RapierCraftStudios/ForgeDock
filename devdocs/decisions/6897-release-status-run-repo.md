# `release status` labels and selects runs by their recorded repo (#6897)

Context: the local release cache holds every repo's runs, so `forgedock release status` run from one checkout could show another repo's newest run labelled with the cwd repo.

Decision:
- `pickId` (local path) takes the newest run whose `state.repo` matches the resolved repo; a run with no recorded repo still matches.
- `collectStatus` labels a run with `state.repo ?? repo`, so `next_actions` and `explain <id>` carry the run's own `--repo`.
- The managed ledger path and the `forgedock.release.status/v1` schema are unchanged.
