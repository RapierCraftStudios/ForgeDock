---
status: fresh
anchor: bin/lean/execution.mjs
created: 2026-11-29
---

# Remote lanes survive a dispatcher restart and an agent upgrade (#6282, #6290)

Status: accepted. Production: a schedd restart, a self-upgrade after `npm install -g`, and `pool upgrade --wait` on a non-shared host each
destroyed every in-flight pool lane (uncommitted sandbox work lost).

## Decision

- Adoption: a resumed dispatcher re-adopts each remote sandbox by id. A sandbox that reads as not running is confirmed over `ADOPT_CONFIRM`
  further polls before the adopt reaps it (one agent or docker hiccup used to read as `exited` and delete a live sandbox). Only a sandbox
  its agent still reports gone or exited after that is requeued.
- Router: `abandon_after_s` (default 1800) is the only abandonment clock, and any dispatcher poll of the sandbox restarts it; a restart
  shorter than the window never abandons.
- schedd self-upgrade (`schedd.mjs`): a version change defers the re-exec while a hosted batch has remote lanes live (log line `deferring the
  re-exec while N remote lane(s) are live`), at most `FORGEDOCK_SCHEDD_UPGRADE_DEFER_MS` (6 h); after that it hands over and says `with adoption`.
- `pool upgrade`: one safety check, `upgradeGate` (`bin/pool/version.mjs`), used by the router route, the agent's `/admin/update` and the CLI.
  Active sandboxes refuse (409), `--wait` makes the agent stop admitting and restart once idle, `--now` forces. An unreadable active count is
  never "idle" (that fail-open is what restarted the non-shared host).
- Lane side: `cs-cred` and `cs-relay` retry a refused or reset connection to the agent for about 60 s (12 x 5 s; `CS_RETRY_MAX`,
  `CS_RETRY_SLEEP_S`) before failing.
