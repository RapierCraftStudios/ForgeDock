---
module: pool
glob: "bin/pool/*"
authority: required
token_cost: 300
last_compacted: "2026-11-15"
---

# Module Dossier: bin/pool

Rolling per-module knowledge log. Hard cap: 150 lines.

## Entry 2026-12-22 — free lane slots and named waits (#6954, #6949)

- `GET /status` reports `free` (sum of ceiling - used over the agents the repo may use) and, at 0, `free_reason` naming each host's cause: disk low with free/floor/reserved GB, lane disk cap, memory, draining, upgrade pending, lane limit. The dispatcher (`capwait.mjs`, `orchestrate.mjs` `grant`) then queues lanes instead of launching them to be refused, keeps `no pool slot: <reason>` as the issue's capacity reason and logs one `capacity.wait` event.
- `free` is omitted (unknown: lanes launch as before) when an open agent has no ceiling or runs an engine behind the router's: `launch()` is what upgrades an idle stale agent, so a 0 there would hold its lanes for good.
- A refusal while slots are free (image building, host busy) keeps its retry-in. Minutes queued on `free: 0` count toward `execution.capacity_fallback_after`.
- Agent `/capacity` adds `host_disk_floor_gb` and `host_disk_reserved_gb`. A launch refused only because of a pending upgrade is `pool.upgrade_pending`, not `pool.host_lane_ceiling`; a host with lane limit 0 no longer hides another host's disk reason.
- The floor is `host_disk_floor_gb` in the agent config, also settable live through router `PUT /agents/<name>/policy` `{floors: {host_disk_gb}}` (default 25 GB; the CLI has no flag for it); set it above any other disk guard on a shared host. Tests: `bin/tests/pool-lane-target.test.mjs`, `bin/lean/capwait.test.mjs`.

## Entry 2026-11-26 — project-deps image layer (#6038)
`bin/pool/project-layer.mjs`. `deriveProjectDeps(worktree, fs)` returns `{ecosystems, lockfiles, node, python, files, hash}`: lockfiles come from depcache `detect`
(pnpm/npm/yarn/uv/poetry, nested service dirs), runtimes from `.nvmrc`, `.tool-versions`, `.python-version` and CI `setup-node`/`setup-python`; `hash` covers lockfile+manifest
contents, runtimes and arch (null when nothing to install). A launch spec carrying `project_deps` {hash, lockfiles, files, node, python} runs on the layer
`<lane image>-p<12 hex>` (FROM the lane image, i.e. the `-t` lane_tools tag when tools are listed; the `-t` and `-p` tags never collide). Deps install under
`/opt/project-deps[/<dir>]` from the frozen-install commands of depcache `depCommands`. The build is single-flight and runs in the background: a launch never waits, it runs the
lane image while the layer builds or after a failed build (failure memo 10 min). `isProjectLayerTagOf` marks `-p` tags as owned in the image prune. Specs without `project_deps` use the same image as before.

## Entry 2026-11-26 — light lanes + heavy-phase tokens (#6047)
Default-off `cfg.elastic_lanes` (pushed through the router `/policy` allowlist). On: a lane is admitted on its base reservation, and each
heavy step leases a token from the agent: `POST /sandboxes/:id/heavy/acquire|release|renew` (sandbox credential, like `creds`/`relay`;
agent-local, reached by the lane at `CS_HEAVY_BASE` via host.docker.internal, so no production ingress rule is involved, as in the relay
entry above). Weight = max(`heavy_weight`, p90 repo history - base) from `estimateFor`, so docker lanes take a token sized from their own
history. A grant needs base reservations + held tokens + weight within effective capacity and live MemAvailable; denied returns
`{granted:false, retry_after_s}` and the client polls; the first holder is always granted. Tokens live in `store.data.heavy`, are refcounted
per sandbox and expire with `heavy_ttl_s` (renewed by the client), on sandbox exit and on destroy. `projectedUse` becomes base + held
tokens, `/capacity` adds `elastic_lanes`, `heavy_tokens`, `heavy_held`, `cpus_free_elastic`, `mem_free_gb_elastic` (the router places on
these) and `lanes_ceiling_derived`. With no explicit ceiling (the router passes its `max_lanes` in the launch body) the agent refuses at the
derived ceiling = default-weight tokens the host holds x `elastic_lane_factor` (3); an explicit `pool limit` or router.json `max_lanes` wins.
Waiting phases hold no token so they already count only the base. Promotion of the flag (R13) needs the live measurement: >=2x lanes at the
same peak memory, no rise in OOM kills or lane wall time. The lane env also gets `CS_CPU_QUOTA` (its `--cpus`).

## Entry 2026-11-24 — dispatcher-seeded repo mirrors (#5949)

- A lane no longer depends on the pool host's own GitHub link. Agent `GET /mirrors?slug=&cache_key=[&upload=]` returns `{mirrors: {<slug>: {<ref>: <sha>} | "absent"}, upload_offset?}` (`bin/pool/agent.mjs`); `POST /mirrors/seed` takes a base64 chunk `{slug, cache_key, upload (bundle sha256), offset, data_b64, sha256}` (a wrong offset is 409 with the resume `offset`) or `{finish: {size}}`.
- `bin/pool/mirror-seed.mjs` applies the bundle in a helper container on the cache volume: copy of `/cache/git/<slug>.git` (or a fresh bare repo) -> `git fetch <bundle>` -> `fsck --connectivity-only` -> rename, under a per-slug flock; a `cs-seeded` marker is written. Any failure removes the tmp copy and leaves the mirror untouched.
- Router: `GET /sandboxes/:id/mirrors` and `POST /sandboxes/:id/seed` relay to the agent chosen for that sandbox id (remembered so `launch` prefers it), over direct and poll transports; chunks over 768 KB (base64) are 413. Older router/agent: 404/405 means the dispatcher falls back.
- `pool/image/entrypoint.sh`: a seeded mirror is cloned `--shared` with no GitHub fetch when it already has the lane ref (else a best-effort fetch, 3 tries); origin is reset to GitHub, so pushes stay there. Unseeded mirrors keep the old clone/fetch path.
- Seed upload limits (#5970): `<state>/seed/*.part` idle over 1 h are swept (at start and on each chunk); one upload is capped at 2 GiB and all `.part` files at 4 GiB (413).
- `execution.repo_source: dispatcher | github | auto` (default auto): github never seeds; dispatcher fails the launch when seeding fails; auto falls back to the GitHub path.

## Entry 2026-11-21 — Per-host lane ceiling (#5735)

- Decision: `devdocs/decisions/5735-host-lane-ceiling.md`.
- `bin/pool/router.mjs`: a lane sandbox is one whose id starts with `fdrsbx-`. Ceiling = the agent state entry's `max_lanes`, else router.json `agents.<name>.max_lanes`; no valid value = no ceiling. Used = placed `fdrsbx-` sandboxes on the agent plus in-flight reservations, taken synchronously before the agent POST (launch and warm claim) and released in `finally`.
- `bin/pool/router.mjs` (#6063): router.json `repos.<owner/repo>.priority` (`reserved|normal|borrow`) and `.reservation` override the lane spec's priority class (the dispatcher sends `borrow` for every repo) in `launch()` and `claim()` placement and in the spec posted to the agent; unset or invalid keeps the spec's class.
- `launch()` skips agents at the ceiling for a new lane id. When none is left and one was skipped for the ceiling: 503 `{error, code: "pool.host_lane_ceiling", agents: [{name, used, ceiling}]}` with Retry-After (a capacity deferral in the dispatcher). Re-launch of a placed id is not re-checked. `claim()` skips capped agents (404, then a cold launch).
- `GET /agents`: each agent gains `lanes {used, ceiling|null}`; the body gains `remote_lanes`. `POST /agents/:name/limit {max_lanes: N|null}` (fd token; 404 unknown agent, 400 bad value) sets or clears the ceiling; re-enrollment keeps it.
- `bin/pool/cli.mjs`: `forgedock pool limit <agent> --lanes N|none`; `status` adds `<agent>: lanes used/ceiling` and `remote lanes across batches: N`. `bin/lean/sandbox-remote.mjs` `agentLanes()` feeds the `--set-max-remote` note.
- Tests: `bin/tests/computeshare.test.mjs` (lane ceiling), `bin/tests/pool-cli.test.mjs`.

## Entry 2026-11-24 — pool status table, owner pause/resume (#5885, parent #5857)

- `forgedock pool status` prints one row per host from router `GET /agents`: HOST, CPUS and MEM GB as used/borrowable/total (used = total - free; borrowable = `cpus_borrowable`/`mem_borrowable_gb` on weighted agents, else free), ACTIVE, THROTTLED, PAUSED (`no`, `owner`, `resize`, `yes`), REASON (owner pause, resize drain, idle gate, last drain). Unreachable agents show `unreachable: <error>`. The `<name>: transport <t>` lines follow. `--json` prints the raw `/agents` body as before.
- New `capacity()` fields (also on `/health`): `owner_paused` always; `idle_gate` (the `notIdle` reason or null), `throttled` (count of throttled active lanes) and `last_drain` `{reason, at, sandbox}` only on weighted agents (reservations or `idle_only`), so flat agents gain no priority fields. `paused` is now `cfg.paused || owner_paused`, so the router stops placing on an owner-paused host.
- `forgedock pool pause` / `resume` run on the host itself: they read agent.json (`--config`, default `/etc/computeshare/agent.json`) and call `POST /pause` / `POST /resume` on the agent's own listen address (127.0.0.1 when it binds 0.0.0.0) with the agent token, never through the router; works for outbound agents too. Pause refuses new launches with 503; running lanes finish. The flag is the file `owner-paused` beside agent.json (state dir when no config path), so it survives restarts; it is separate from the resize drain's `cfg.paused`, which a resize clears.
- `forgedock pool uninstall [--yes]` removes the agent from this box by running the shipped `pool/install/uninstall-agent-{linux,macos}.sh` (Windows: `uninstall-agent.ps1`); no `--config` (the scripts use the fixed install paths, nothing from the command line reaches a delete). Without `--yes` it runs the script with `--dry-run`, so the preview is exactly what `--yes` does. Tests: `bin/tests/pool-cli.test.mjs`, `bin/tests/computeshare.test.mjs` (#5885, #5956).

## Entry 2026-11-24 — One-command installers: /install, Linux/macOS uninstall (#5883, parent #5857)

- `GET /install` (router, `auth: none`) serves `installScript()`: a POSIX sh script with only `cfg.public_url` baked in, never a token. `curl -fsSL <router>/install | sh -s -- --code CODE [--name N --cpus N --mem GB]`; the code goes to `/bootstrap/bundle.tar.gz?token=` (checked, not consumed) and `/enroll` (consumed). Detects `uname` Linux|Darwin and runs `install-agent-linux.sh` or `install-agent-macos.sh` with `--outbound` (always). `--uninstall` runs the shipped `uninstall-agent-{linux,macos}.sh` from the installed code root (bundle fallback when `--code` is given). `--dry-run` prints the plan (code redacted).
- Idempotent: with an agent token present (`/etc/computeshare/agent.token`, macOS `/usr/local/etc/computeshare/agent.token`) the bootstrap and the installers reuse the installed code (no bundle download, so a used code works) and never re-enroll.
- Install marker `/etc/computeshare/installed-by` (macOS `/usr/local/etc/computeshare/installed-by`): one line per component the installer added (`docker`, `node`, `sysctl`, `fstrim.timer` only if this install enabled it). `uninstall-agent-linux.sh` stops and removes `computeshare-agent.service`, removes this agent's containers and volumes by `computeshare.agent=<id>` label (id from agent.json `agent_id`/`name`), `forgedock-lane` images, `/opt/computeshare`, `/etc/computeshare`, `/var/lib/computeshare`, the sysctl drop-in; `/opt/node`, fstrim.timer and docker only when marked. Never `docker system prune`. No user is created, so none is removed. `--dry-run` prints `would run:`/`would remove:` lines; a clean host is a no-op.
- macOS: needs a running Docker Desktop / colima (never installed); node and code under `/usr/local/computeshare`, state `/usr/local/var/computeshare`, LaunchDaemon `io.forgedock.computeshare-agent` with the console user's `DOCKER_HOST`; agent listens on 127.0.0.1 (lanes use host.docker.internal). `uninstall-agent-macos.sh` boots it out and removes plist, dirs and labelled docker objects.
- `forgedock pool enroll --outbound` prints the curl|sh line first, then the unchanged `OUTBOUND=1 ...` line; `--one-liner` prints only the curl|sh line. Scripts honour `CS_PREFIX` (tests only). Tests: `bin/tests/pool-install.test.mjs`.

## Entry 2026-11-23 — Outbound-only agent transport (#5882, parent #5857)

- An agent enrolled without `url` (`POST /enroll` {token,name}) is stored `{name, transport:"poll", token}`; the router never dials it. `agentCall` (`bin/pool/router.mjs`) enqueues the request and awaits the reply (rejects at once when the agent has not polled for `poll_offline_s`, default 60, so callers answer 502 / `ok:false` in `capacities()`).
- Agent side (`startPoll`, `bin/pool/agent.mjs`, on when `outbound: true` in agent.json): `GET /agent/poll?wait=25` (router clamps to 55s; 204 on timeout; the poll is the heartbeat), runs the request on its own bearer-checked API via loopback, `POST /agent/reply/:rid`. Reconnect backoff 1s..30s. Queue is in memory (a router restart drops it).
- The local listener stays for the lanes' credential calls; `install-agent.sh` binds it to the docker bridge (`AGENT_LISTEN_HOST`, default 172.17.0.1) in outbound mode. `forgedock pool enroll --outbound` prints `OUTBOUND=1 install-agent-linux.sh ...`.
- Long-poll chosen over WebSocket: no stdlib WS server, no new dependency. Tests: `bin/tests/pool-outbound.test.mjs`.

## Entry 2026-11-22 — Priority classes, reservations, borrowing (#5856)

- `spec.priority` is `reserved | normal | borrow` (default `normal`; anything else is 400). Lanes send `borrow` (`bin/lean/sandbox-remote.mjs`). Agent config: `reservations: [{name, cpus, mem_gb}]`, `idle_only`, optional `idle_max_owner_load_per_core` (0.5), `idle_min_free_mem_gb` (4), `cpu_shares` ({reserved 4096, normal 1024, borrow 128, throttled 2}), `drain_grace_s` (20), `cores`. Owner load (#6574) = instantaneous host CPU busy per core (`/proc/stat`; loadavg fallback) minus the CPU of this agent's non-reserved lanes (lane + dind, docker stats); reserved-lane and co-tenant CPU stays counted.
- Admission (`admit` in `bin/pool/agent.mjs`): reserved is admitted up to its reservation whatever borrow/lanes use (503 `pool.reservation_full` past it, 400 for an unknown name); it skips the live-load gate. Reclaim order: every borrower is throttled (`docker update --cpu-shares 2`), then the newest borrowers are SIGTERMed (the lane checkpoints and reports `run.interrupted`, so the router/dispatcher reschedules it), SIGKILL after `drain_grace_s`, only as many as cpu and memory need. `normal` only gets space outside every reservation. `borrow` gets any physical headroom, i.e. reserved-but-idle space.
- A reservation is idle when no reserved sandbox holds it; usage inside a running reserved sandbox is not lent (rejected for now: live-usage borrowing, needs `memory.high` which the docker CLI does not expose).
- `idle_only`: borrow is admitted only while owner load per core (host load minus this agent's own sandboxes' sampled cpu) is under the floor and free memory above it (503 `pool.not_idle`). Each `reap()` throttles borrowed lanes when the owner is busy, drains one per pass if that did not help, and lifts the throttle when idle and no reserved sandbox runs.
- Weights (`--cpu-shares`) and the new `/capacity` fields (`cpus_free_unreserved`, `mem_free_unreserved_gb`, `cpus_borrowable`, `mem_borrowable_gb`, `reservations[]`, `idle_only`) appear only when `reservations` or `idle_only` is configured; other agents are byte-identical to before. The router (`fitsPriority`/`headroom`) places reserved on the host holding the reservation, normal on unreserved headroom, borrow preferring free non-reserved capacity.
- One agent per docker daemon: `reap()` removes any labelled container not in its own store, so reservations live inside the single agent.
- `forgedock pool enroll --agent-url http://127.0.0.1:<port>` prints a Linux install command with `AGENT_URL` set (SSH-tunnel hosts).
- Tests: `bin/tests/computeshare.test.mjs` (`#5856`).

## Entry 2026-11-23 — lane disk cap, prune, fstrim, sparse VHD (#5884)

- `bin/pool/disk.mjs` (pure, dependency-free): `laneDiskUsedGb`, `planDiskCap` (ok|prune|full), `fstrimDue`, `runFstrim` (never throws). Keys: `lane_disk_cap_gb` (unset = off, `/capacity` byte-identical), `disk_prune_at_pct` (80), `fstrim_interval_s` (6 h), `fstrim`, `docker_root`.
- `launch` answers 503 `pool.disk_cap` at the cap; the router skips `disk_capped` agents and defers with the same code. From the threshold `reap()` runs label-scoped `containerPrune`/`imagePrune` (`docker.mjs`, #5881 scoping), builder prune and `cacheSweep`, then fstrim.
- Installer: `.wslconfig` `[experimental] sparseVhd=true` plus `wsl --manage --set-sparse` (reverted with the backup on uninstall); Linux enables `fstrim.timer` best effort. Tests: `bin/tests/pool-disk-cap.test.mjs`.

## Entry 2026-11-15 — Environment snapshots (#5714)

- Design, failure modes and rejected options: `devdocs/decisions/5714-env-library.md`. User guide: `docs/ENV-LIBRARY.md`.
- Switch: forge.yaml `env.snapshots.enabled` (default false). The dispatcher (`bin/lean/sandbox-remote.mjs`) adds `spec.env_snapshots {enabled, ready, keep, max_age_days}` and the lane env from `laneEnvFor` (`FORGE_ENV_SNAPSHOTS=1`, `FORGE_ENV_ROOT=/cache/env`, `FORGE_ENV_PREFIX=/work/env`, `FORGE_ENV_LANE_TOOLS`, proxy variables). Off: neither is present.
- `bin/pool/agent.mjs`: `launch` adds `FORGE_ENV_IMAGE` (the lane image, part of the key) and, after the lane container started, calls `ensureEnv`: one helper container `cs-envbuild-<cache key>` (label `computeshare.env=1`, so the sandbox orphan reaper ignores it; `--rm`) per cache volume, at most every `ENV_ENSURE_GAP_MS` (5 min). Args come from the pure `envEnsureArgs`. It mounts only the repo's cache volume and runs `forgedock env ensure` (clone from `/cache/git/<slug>.git`, build if missing, stage, gc). Never awaited; a failure is a log line. Agent config: `env_build_cpus` (2), `env_build_mem_gb` (4).
- Mounts are unchanged: the store is `/cache/env`, on the volume that already holds `/cache/work/<id>` (#5696), so a claim is a rename. `bin/pool/warm.mjs` keeps `env_snapshots` in the stored warm spec.
- `pool/image/entrypoint.sh` writes the apt proxy file when `FORGE_APT_PROXY` is set. `pool/services/` holds the opt-in proxy and git-mirror compose file (not started by anything).
- Tests: `bin/tests/env-library.test.mjs`.

## Entry 2026-11-15 — CI runner events (#5688, parent #5687)

- `bin/pool/ci-events.mjs` validates and stores events pushed by CI runners; `bin/pool/router.mjs` exposes them.
  - `POST /ci/events` (auth class `ci`: a bearer from router config `ci_tokens[]`, or the fd token). The body is one event or an array of at most 200. The whole array is validated first, so one bad event stores nothing. Replies 202 `{accepted, seq}`.
  - `GET /ci/events?repo=&sha=|pr=&since=<seq>&wait=<s<=60>` (fd token only) long-polls and returns `{events, next}`. Resume with `since=next`.
- Event keys: `type` (`job_started|step_started|step_failed|test_failed|job_finished|runner_unhealthy`), required `repo`, `sha`, `run_id`, `job`, `ts`; optional `pr`, `step`, `exit_code`, `class`, `lines[]` (at most 40, each at most 500 chars), `test{id,file,line,message}`. A missing or malformed key is 400 naming it. Over the line or batch limits is 413. Unknown keys are dropped.
- Ingest stamps `received_at` and a global monotonic `seq` (restored from the NDJSON on restart).
- Memory is a circular ring per (repo, sha) holding 2000 events with a 24 h TTL. Disk is `<state_dir>/ci-events/<repo-key>.ndjson`, appended once per request per repo. It rotates to `<repo-key>.<YYYY-MM-DD>.ndjson` on a new UTC day, and the last 24 h are reloaded on start.
- Bench (`bin/pool/ci-events.test.mjs`): 10 000 events in batches of 200 ingest at well over 2000 events/s, with RSS growth under 50 MB (about 60k events/s and +14 MB on the dev host).
- The router is reached directly on :7710, so no ingress rule is involved.
- Classifier (#5690): `bin/lean/ci-classify.mjs` `classifyCiFailure({step,lines,test,flakes})` returns `{class,signature,downstream}` with `deterministic-setup`, `generated-artifact-stale` (both `downstream: true`), `infra` (`INFRA_SIGNATURES`), `flaky-suspect` (ledger `signature_hash` hit, only over a would-be `code`) and `code`. A test failure is never setup/stale. `createCiEvents` fills `class` on `step_failed`/`test_failed` events that carry lines or a test but no `class` (options `classify`, `flakes()`; the router passes no ledger yet). `failFastDecision(event, policy)` answers `cancel` only for downstream classes under `fail_fast: deterministic` (default `off`); cancelling is the subscriber's job, never the router's.

## Entry 2026-11-16 — agent bundle closure (1.61.0 outage)

The router ships agents only `AGENT_BUNDLE_PATHS` (`package.json`, `bin/pool`, `pool`; `router.mjs`, used by `sendBundle` for self-update and bootstrap). 1.61.0's `bin/pool/ci-events.mjs` statically imported `../lean/ci-classify.mjs`, so every self-updated agent crash-looped with `ERR_MODULE_NOT_FOUND` at import (Legion down ~2.5 h). Rule: nothing under `bin/pool` may statically import outside the bundle paths; router-only extras load with a dynamic import that tolerates `ERR_MODULE_NOT_FOUND` (ci-events: classify becomes null and events pass through unclassified). `bin/tests/pool-agent-bundle.test.mjs` unpacks exactly the bundle paths into an empty directory and imports `cli.mjs`, `agent.mjs`, `router.mjs` and `ci-events.mjs` there; it fails on the 1.61.0 code.

- **dind /work bind sources (#5738, 1.61.1 regression):** since #5696 the lane's `/work` is a symlink to `/cache/work/<id>`, and the private dockerd shares only the cache volume. The dind container now boots through `DIND_BOOT`, which makes the same `/work` symlink before `exec dind dockerd`, so `docker run -v /work/...` from a lane resolves to the checkout. Verified on Legion: the old boot gives an empty dir and the new boot reads the file. Any change to sandbox mounts needs this dind bind canary on a pool host before agents are upgraded.

## Entry 2026-11-21 — WSL host-disk admission (#5733)

- `bin/pool/health.mjs` `hostDiskFree` (WSL only: osrelease /microsoft/i; Lxss BasePath drive via reg.exe over the interop socket, else /mnt/c) feeds `host_disk_free_gb`/`host_disk_low` in agent `capacity()`; `launch` answers 503 `pool.disk_low` under `min_host_disk_free_gb` (25) or after `sandbox_disk_growth_gb` (3.5) × (active + 1), and the router skips `host_disk_low` agents with its own 503 `pool.disk_low`. It is a capacity deferral (lane `SANDBOX_CAPACITY`), never a failure; unreadable means no field and no gate.

## Entry 2026-11-22 — CI runner autoscaler (#5695)

- `bin/pool/ci-autoscale.mjs`: pure `admitRunner`, `planScale`, `runnerPriority`, `decisionRecord`, plus `createAutoscaler` (router side). Off unless router config `ci_autoscale.enabled`; with it off, lane sizing and placement are untouched.
- Demand: `POST /ci/workflow-job` (auth class `ci`, same tokens as `/ci/events`; the router is reached directly on :7710, so no ingress rule) takes a GitHub `workflow_job` payload (queued, in_progress, completed), keyed by the label in `ci_autoscale.labels`. A jobs-API poll (`ci_autoscale.repo`, every `poll_s`, default 300) is the fallback; queued entries the API no longer lists, and any entry over 6 h old, are dropped.
- Reconcile runs at the end of the router `tick` on the agent with the most MemAvailable. It plans starts and stops per label (`min` warm, `max` cap, size from `labels.<l>.size`, default 1 cpu / 2 GB), admitted in priority order deploy > release CI > lane > PR CI. A waiting lane holds ordinary PR CI. Start = `generate-jitconfig` then agent `POST /runners`; stop = agent `DELETE /runners/:name` for an idle runner above `max(min, queued)`.
- Floors (`ci_autoscale.floors`): `mem_available_gb` 3, `load_per_cpu` 0.8, `net_rx_mbps_max` (unset = off; deploy is exempt), and `lane_floor` `{cpus, mem_gb}` (default 2 / 3) of pool `cpus_free`/`mem_free_gb` that CI never takes. `windows: [{from,to,why}]` (ISO) are maintenance windows: no starts and no stops.
- `dry_run: true` logs every decision (`ci-autoscale {...}` with `inputs`) and starts nothing; the last 200 are kept on `router.autoscale().decisions`.
- Agent: `POST /runners` starts one `--ephemeral` runner container from a JIT config (`--rm`, 2 GB cap, label `computeshare.runner=1`, not `computeshare=1`, so the orphan reaper ignores it; the config goes in a 0600 env file, never argv). Runners count in `cpus_free`/`mem_free_gb` like a lane. `capacity()` adds `runners` and `net.rx_mbps` (host RX since the last call). Exited runners are forgotten by the reaper sweep.
- Deferred: per-job measured sizes and result reporting (need the AlterLab #40991 dataset endpoint), live acceptance numbers (queue wait, 14-day OOM, before/after CI wall time), and promotion of the flag (first cohort `alterlab-ci` only, 3 days of `dry_run` first).

## Entry 2026-11-22 — cache volume hygiene (#5757)

- `bin/pool/cache-sweep.mjs`: pure `planCacheCap` (oldest-first, live work dirs never chosen) and `planIdleEviction` (last use known, idle, unreferenced, not never-evict); `sweepVolume` runs in a lane-image container (`docker.sweepCache`, 10 min timeout, source passed via env) and ages out uv/npm/pip/poetry, forge-depcache, env entries, prunes pnpm, `git gc --auto`.
  - #5901: depcache is swept per snapshot (`forge-depcache/<repo>/<eco>-<key>`): age-out and LRU trim (`planDepcacheCap`, `depcache_max_gb`, default 40) go by the snapshot's `last-used` stamp (then manifest `created`, then mtime), a snapshot with a `.lock` under 2h old is kept (also by the volume cap, #5898), stale tmp dirs and locks are cleaned, and the sweep result carries `depcache_bytes` per repo (surfaced in `/capacity` and `pool status`).
- `agent.mjs` `cacheSweep` runs from `reap()` every `cache_sweep_interval_s`; failures land in `/capacity` `cache_sweep_error` (also work-dir sweep/destroy failures), sizes in `cache_volumes`. Volumes are created with label `computeshare.cache=1` (`docker.createVolume`); `gc.mjs` reports them, never reclaims (`forgedock.owner=1` stays the only reclaim label). Entrypoint writes `/cache/.last-used`.
- #5901: the per-repo depcache cap also runs at the start of each new launch (throttled to once a minute), so it is trimmed before the lane writes a new snapshot.

## Entry 2026-11-24 — mirror integrity, net.transient, live --clear-breaker (#5947)

- `pool/image/mirror.sh` (installed as `cs-mirror`; `checkout_repo` calls `cs-mirror prepare <url> <mirror>`): a mirror is valid with refs and no zero-length file under `objects/` (`MIRROR_FSCK=1` adds `fsck --connectivity-only`). Valid: `ok`, the lane clones with `--reference`. Bad: quarantined as `<name>.git.corrupt-<ts>`, the lane clones directly (`direct`), and one background rebuild runs. A failed mirror step never fails a lane.
- Builds hold a per-repo `flock` (`<name>.git.lock` under `/cache/git`), clone into `<name>.git.tmp-<pid>` with retries and rename only when refs exist, so a timed-out clone leaves no `<name>.git`. Ten concurrent lanes on a missing mirror build it once.
- `forgedock env ensure` does the same validity check before `git clone --shared`; an unhealthy mirror is "not ready" (exit 0) unless `--url` gives a direct clone source.
- `orchestrate.mjs`: git transport failures (`GIT_TRANSPORT_TEXT`: curl 56/28, early EOF, RPC failed, invalid index-pack output, unexpected disconnect, not a local repository) end a lane as a `net.transient` deferral with the #5161 backoff, capped by `max_deferrals`. They never reach `noteEngineError`, so the breaker does not count them.
- `forgedock orchestrate --clear-breaker <id>` on a schedd-hosted batch sends `{op:"clear-breaker"}`; the runner consumes the batch's `clear-breaker` request file, resets its in-memory breaker, writes `clear-breaker.ack`, and the CLI prints whether the live runner acknowledged. Unhosted batches keep the state.json rewrite.

## Entry 2026-11-24 — device login, accounts, per-box policy (#5886)

- `router.mjs`: `POST /device/code` (auth none; rate limited by `device_codes_per_min`, TTL `device_ttl_s`), `POST /device/approve` (forgedock token; binds a user code to an `account` label), `POST /device/token` (poll: `authorization_pending`, `slow_down` when faster than `interval`, `expired_token`, then a single-use enroll code carrying the account). `enroll()` stamps `account` on the agent record; legacy tokens and `/codes` are unchanged. State lives in `store.data.devices`, read with `own()`.
- `GET /agents?account=` filters agents (and their sandboxes); `account`/`policy` appear only on records that have them, so legacy output is byte-identical. `launch`/`claim` honour `spec.account` (only that account's agents); no account means any agent, as before.
- `PUT /agents/:name/policy` validates an allowlist (`cpus`, `mem_gb`, `idle_only`, `paused`, `floors.host_disk_gb`), stores it on the record and pushes to the agent's `POST /admin/policy`; an unreachable box keeps `policy_pending` and `tick()` re-pushes. The agent persists the keys beside its config; the router's `paused` is `policyPaused`, separate from `owner_paused`, so the router can never clear the owner's pause.
- CLI: `pool link <user_code> [--account A]`, `pool policy <agent> [--cpus --mem --idle-only --pause]`, `pool status --account A` (ACCOUNT column only when an agent has one). Installer: `install-agent-linux.sh --device`. Tests: `bin/tests/pool-device.test.mjs`.

## Entry 2026-11-24 — WSL host-memory floor (#5967)

- `health.mjs` `hostMemFree` (WSL only; powershell.exe over the interop socket: `FreePhysicalMemory` KB to GB plus `vmmem*` working sets) returns `{free_gb, vmmem:[{name,gb}]}`, null off WSL or on any error. The agent caches it 30 s and adds `host_mem_free_gb`, `host_mem_low`, `host_mem_floor_gb`, `vmmem`, `mem_paused` to `capacity()`; null means no field and no gate.
- `launch` answers 503 `pool.host_mem` (reason `host_mem`) under `host_mem_floor_gb` (4), after the disk gate, before any docker run; `Retry-After` is `host_mem_retry_after_s` (60). The router skips `host_mem_low` agents and defers with the same code (lane `SANDBOX_CAPACITY`). `reap()` pauses the newest running sandbox below floor/2 (`memPaused`, lease kept) and resumes at floor + `host_mem_resume_margin_gb` (1).
- `pool status` prints `<agent>: host_mem_free_gb N, other VMs: ...` and a WARNING when low (stderr, like the disk line). Tests: `bin/tests/pool-host-mem-gate.test.mjs`.
- The VM-restart class is the existing `sandbox.lost` (#5859, breaker-exempt); no separate `pool.vm_restart` code. `orchestrate-envhold.test.mjs` covers N lanes lost together.

## Entry 2026-11-24 — package cache layout pinned to entrypoint (#5969)

- `pool/image/entrypoint.sh` points `UV_CACHE_DIR`, `npm_config_cache`, `POETRY_CACHE_DIR` and `PIP_CACHE_DIR` at `/cache/forge-depcache/stores/*`, the same layout as `depcache.mjs` `env()`. `cache-sweep.mjs` `PACKAGE_STORES` still includes `LEGACY_STORES` (`uv`, `npm`, `pip`, `poetry`) so old volumes and old images stay swept, capped and pruned. `pool-cache.test.mjs` pins every `/cache/...` path exported by the entrypoint to a `PACKAGE_STORES` entry.

## Entry 2026-11-26 — per-worker lane target and draining (#6061)

- `lane-target.mjs` is pure: `step()` moves a worker's lane target with the orchestrator's AIMD thresholds (imported from `lean/concurrency.mjs`): +1 per `lane_hold_s` (60) window while load is under 1.0/core and free memory is above floor + headroom, halve (min 1) on load above 1.5/core or memory under the floor, never above the ceiling. `drainState()` says draining when paused (owner, policy, config) or the host stayed pressured for `drain_busy_s` (300).
- The agent evaluates it once per `reap()` (`laneTick`). The loop is on only with an integer `cfg.max_lanes` (the ceiling) and `cfg.lane_autoscale` not false; it starts at `cfg.lane_start` (1). `capacity()` adds `lane_target`, `lane_ceiling` (loop on only), `draining`, `draining_reason`, `accepting`. `launch` answers 503 `pool.draining` while draining and 503 `pool.lane_target` when `active >= lane_target`. Draining never stops a running lane; `drainOne` stays only for idle_only borrowed lanes and the disk/mem pauses are unchanged.
- Router: `ceilingOf` is the lower of the configured `max_lanes` and the `lane_target` from the agent's last `/capacity` (no report = the static ceiling, as before; `pool limit` is unchanged). Placement (`launch`, `claim`) skips agents reporting `draining` or `accepting:false`. A join/leave mid-batch is safe: an agent that stops answering has its pending reservations and reported target dropped, and a newly enrolled agent is eligible on the next `capacities()` poll.
- `pool status` shows `lane target N/ceiling` and `draining: <reason>` in REASON. Tests: `bin/tests/pool-lane-target.test.mjs`.

## Entry 2026-11-26 — per-repo agent affinity (#6041)

- `router.json` `repos.<slug>.agents` (allowlist) and `exclude_agents` pin a repo to hosts. `placeable(c, spec)` in `router.mjs` is the one eligibility rule: account (#5886) AND allowlist AND not excluded. `launch()`, `claim()` and `seedAgent()` all use it, so no placement path bypasses it. A repo whose allowed agents are all busy gets the usual 503 capacity deferral, never another host.
- `agents` counts only when a non-empty array of strings; empty or any other type is unset (any agent), so unset config behaves exactly as before. `exclude_agents` subtracts from the allowlist. Seed picks use the slug of the `/sandboxes/:id/mirrors` query or `/seed` body.
- `GET /status?repo=<slug>` and `GET /agents?repo=<slug>` return only the repo's placeable agents (and their sandboxes); `httpTransport.capacity({repo})` sends it, so the dispatcher admits against capacity the repo can use. No `?repo=` = unchanged. Tests: `bin/pool/affinity.test.mjs`.

## Entry 2026-11-26 — engine-aware placement (#6091)
- `launch()`, `claim()` and `seedAgent()` order agents on the router's own engine (`versionOf(repo_root).version`) before headroom/cpus; an agent with no version in `/capacity` is neutral (capacity order, as before). `execution.min_lane_engine` rides in the launch spec: agents below it are dropped and, if none is left, the launch is a 503 `pool.engine_old` deferral (retry after `engine_old_retry_after_s`/`retry_after_s`). Unset, lower-engine agents stay a fallback.
- `status()` agents carry `engine_version` and `engine_skew` (below the target); `pool status` shows an ENGINE column and `SKEW`. `pool upgrade` and `forgedock update` name agents still on an older engine.
- The orchestrator re-admits an engine-held remote lane on the agent's engine (`envHold.agentVersion`, from the router status), not its own.

## Lane image distribution (#6166)

- `publish.yml` pushes `ghcr.io/rapiercraftstudios/forgedock-lane:<version>` (and `:r-<recipe hash>`, linux/amd64) after each release. The package must be public.
- `bin/pool/lane-image.mjs` `provideLaneImage` (self-update and `ensureImage`): present locally, else `docker pull` + retag to `forgedock-lane:<version>` after checking the `forgedock.recipe` label equals `versionOf().image`, else the local build (today's path). Mismatched pulls are removed.
- Pull and build are retried once under temporary `/etc/hosts` IPv4 pins on an IPv6 dial error (`cannot assign requested address`, `network is unreachable`); pins are marked `# forgedock-ipv4-pin` and removed afterwards.
- Seed a host by hand: `docker pull ghcr.io/rapiercraftstudios/forgedock-lane:<version> && docker tag ... forgedock-lane:<version>`. Decision: `devdocs/decisions/6166-prebuilt-lane-image.md`.
- Telemetry (#6476): `capacity()` and the launch answer report `image_tag`, `image_version` (the running version for the default tag; none for a custom `cfg.image`) and `image_source` (`present|pulled|built`, from `provideLaneImage`; a self-update's result is kept in `state.json` `image_source` across the restart). Lanes get `FORGE_IMAGE_TAG`/`FORGE_IMAGE_VERSION`/`FORGE_IMAGE_SOURCE` (read by the lane-audit stamp); the router passes `image_version`/`image_source` beside `engine_version`; `sandbox-remote` `result()` returns `imageVersion`/`imageSource`. Decision: `devdocs/decisions/6476-lane-image-telemetry.md`.

## Entry 2026-11-28 — WSL-aware host memory, max pause, bounded heavy wait (#6270)

- `hostMemFree` now reports effective free = Windows `FreePhysicalMemory` + the guest's reclaimable memory (`MemAvailable - MemFree` from `/proc/meminfo`, injectable as `meminfo`), because on WSL the guest page cache holds Windows RAM and the raw reading sat at 1-2 GB with 13+ GB available. `win_free_gb` and `guest_reclaimable_gb` are returned too. One reading feeds admission (`launch`, `/capacity`), `hostMemPressure` and the heavy gate (`heavyAcquire`).
- A sandbox memory-paused longer than `host_mem_max_pause_s` (600) is stopped with `sandbox.mem_pressure` (`memPressure`, worktree and volume kept, retention `keep_disk_pressure_s`); `GET /sandboxes/:id/result` answers `mem_pressure: true` and the lane provider settles it as a deferred outcome, like `sandbox.disk_pressure`.
- A memory-paused sandbox keeps the host `host_mem_low` for admission even when the probe returns nothing.
- `heavyAcquire` refuses under the floor for at most `heavy_mem_max_wait_s` (600) per sandbox; then it replies `denied: true` (reason ends `env`), `acquireRemote` returns `{denied, env}` at once and `heavy.mjs run` exits 75 with the `forgedock heavy:` line (infra, not a code failure). Tests: `bin/tests/pool-host-mem-gate.test.mjs`, `pool-heavy-token.test.mjs`, `bin/lean/heavy.test.mjs`.

## Silent agent: fence and re-place (#6536)

A poll-transport agent that stops polling is reported with `silent_for_s` (`capacities()`, `GET /agents`) and is never chosen for a launch or seed once past `poll_offline_s`. The dispatcher (`providerLanes`, `adopt_grace_min`, default 10) asks `provider.agentSilentMs`; past the grace it calls `POST /sandboxes/:id/fence`. The router refuses while the agent answers, otherwise re-keys the record to `<id>~fenced-<ts>` (`fenced:true`, `origId`) so the id is free; nothing is deleted and `tick` never destroys a fenced record. When the agent is reachable again, `tick` calls the agent's `POST /sandboxes/:id/fence`: it marks the sandbox fenced, stops the lane (TERM), answers 409 `fenced` to lease renewal, refuses a relaunch of that id (409 `pool.fenced`) and the reaper skips it, so the directory is preserved. The lane restarts fresh; `run-issue` resumes from the pushed branch or open PR. `onReplaced` posts one `FORGE:DECISION` per lane.

## Entry 2026-12-07 — host power gate (#6518)

- `bin/pool/health.mjs` `hostPower` returns `{on_battery, percent, source}` or null (no battery or unreadable: no field, no gate). WSL reads Win32_Battery over powershell.exe (BatteryStatus 1/4/5 = discharging) and falls back to the `/sys/class/power_supply` passthrough; Linux reads `/sys/class/power_supply` (Mains online=1 is AC, Battery status Discharging is on battery).
- The agent caches it 30 s (injectable `hostPower` option). `drainState` takes `onBattery` (after the paused reasons, before busy), so `capacity()` (and `/health`) report `accepting:false`, `draining_reason:"on_battery"` and `power: {on_battery, percent, floor_pct, source}`; `launch` answers 503 `pool.draining`. Admission resumes on the next poll after AC returns.
- Below `battery_floor_pct` (agent config, default 50) while on battery, `reap()` calls `drainOne` on every running lane (reason `on battery N%`); the existing drained-lane relaunch (#5856) lets the router/dispatcher requeue it. `pool status` REASON shows `on battery N%`. Tests: `bin/tests/pool-battery.test.mjs`.

## Entry 2026-12-17 — one resident host probe, none on a 0-lane host

- `health.mjs` `createHostProbe` replaces the PowerShell process per memory reading and per battery reading: one `powershell.exe -Command -` is started on the first `refresh(maxAgeMs)`, asked over stdin for both figures, and restarted only after it exits or misses 10 s. It exits by itself when the agent dies (stdin closes). `hostMemFree` and `hostPower` now only parse its answer. A failed query reads as null (unknown: no gate), as before.
- The gates read `hostProbe.last()` synchronously, so the agent awaits `freshHost()` first: `launch`, heavy acquire, `/capacity` and `/health` accept a reading up to 30 s old; `reap()` takes a new one whenever a sandbox is active and none when idle (its memory and battery passes act on running sandboxes only). `/capacity`, `/health` and heavy acquire wait at most 4 s, then use the last reading.
- `pool limit` lives in the router, so `GET /capacity` carries `?max_lanes=0` for an agent limited to 0. With nothing running or launching, that agent is not probed, its resident process is ended, and `host_mem_*`/`power` are absent from its answer. A direct launch on it is still gated on a fresh reading. An older agent ignores the parameter; an older router never sends it.
- `hostDiskFree({ memo })`: the distro's drive letter is looked up with `reg.exe` once per agent start, not per reading.
- Measured on a WSL2 host over 5 minutes, Windows process starts per minute including conhost: 0 lanes 12 to 0.4, one lane 13.2 to 0.8 (the "after" starts are all at startup). Tests: `bin/tests/pool-host-probe.test.mjs`.
