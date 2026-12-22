# 6528: the base probe runs as a pool sandbox job, verdict cached per sha in the router

Decision: with a pool router configured, `basered-pool.mjs` launches one deterministic sandbox job (`baseprobe-<repo>-<base>-<sha12>`) that runs the `verify.invariants` and the confirming re-run; the dispatcher only classifies and attributes. The verdict is cached in the router (`GET/PUT /basered`, keyed by exact sha, newest 64 kept, a rebuildable cache). Admission waits for the exact-sha verdict (`pending` holds every admission, no stale verdict, no lazy re-check), per the North Star amend. No router keeps the host `probeBase`.

Rejected: serving a stale verdict while re-checking lazily (a gate that stops meaning anything); a new CLI subcommand for the sandbox (the job is an inline `node -e` program in the existing sandbox image).

#7017: the job clones the base branch (the entrypoint's `git clone --branch` takes no sha) and its program checks out the exact sha in the sandbox's start directory. A sha whose probe failed no longer holds admissions while it is retried, and no wait without a verdict exceeds `MAX_HOLD_MS` (10 min), however slow the dispatch passes are. The wait is logged as `base.probe_pending` and named in the stall alert.

Δm: none.
