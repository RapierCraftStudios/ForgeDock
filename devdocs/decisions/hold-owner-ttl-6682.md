# forge:hold owner and TTL (#6682)

`forgedock issue hold <n> --reason ...` records a `FORGE:HOLD {owner, reason, expires}` comment (default TTL 72h, `--ttl` hours). The comment is required; the label alone is no longer set by the CLI.
Expired holds are released by the runner's reconcile pass (`reconcile.gh`, bin/engine-cli.mjs) and by `forgedock issue stale-holds --release`; ownerless holds (label with no record) are reported, never auto-released.
Selectors surface held / `workflow:waiting-dependency` / `workflow:invalid` counts (`parseSelected(...).excluded`, shown in the runner decision log and `--status`).
Logic lives in bin/lean/hold.mjs; orchestrate.mjs holds wiring only.

## Trusted writers only (#6845)
`parseHold` ignores a `FORGE:HOLD` record unless its comment's `authorAssociation` is OWNER, MEMBER or COLLABORATOR (raw string comments from internal callers stay trusted). A drive-by commenter can neither pin a hold (far-future `expires`) nor force its auto-release (past `expires`).

## Stale records and the owner lookup (#6843)
A `FORGE:HOLD` record older than the latest `labeled forge:hold` event belongs to an earlier hold and is ignored: a label-only re-hold after an expired (or early-released) record is ownerless and escalated, not auto-released. `expiredHolds`/`releaseExpired`/`holdReport` take `repo` and read the label time with `gh api repos/<repo>/issues/<n>/events` (`holdEventsArgs`); without `repo` (`stale-holds` without `--repo`) the check is skipped, and a failing events read leaves the hold held. The gh wrappers (`forgedock.mjs` issue, `engine-cli.mjs` reconcile and `--status`) never append `-R` to a `gh api` call, which also fixes `issue hold --repo` recording an ownerless hold (`gh api user` rejected `-R`).
