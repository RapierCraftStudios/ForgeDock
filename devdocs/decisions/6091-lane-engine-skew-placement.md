# 6091: lane engine version skew

Lanes run the engine from the pool host's lane image, so hosts on different agent versions ran different engines.

- Router (`bin/pool/router.mjs`) orders agents whose engine matches its own version first in launch/seed/claim; lower-engine agents stay a fallback.
- Optional `execution.min_lane_engine` (forge.yaml) is passed in the launch spec by `bin/lean/sandbox-remote.mjs`; if no agent meets it the router answers 503 `pool.engine_old` (a deferral).
- `sandbox-remote.mjs` keeps the placed agent's engine on the result (`engineVersion`); `orchestrate.mjs` keeps it on the row, so the ran version is recorded.
- Lanes held on `env.engine_skew` are re-admitted by the engine of the agent that will run them (`envHold.agentVersion`), not the orchestrator's.
- `pool status` shows ENGINE with a SKEW flag; `pool upgrade` names agents left behind.
- #6537: the gate is the default. The dispatcher sends its own major.minor.0 as `min_lane_engine` when forge.yaml sets none (`bin/engine-cli.mjs`), and the router falls back to its own version for requests that carry none (launch, claim, seed). A stale-only pool defers with `pool.engine_old` before any sandbox starts.
- `pool upgrade` drains a busy agent and retries a 409, then continues with the other agents. An agent's `upgrade_window` (router config, UTC) blocks restarts outside it with HTTP 423, force included.
- `--status` prints one line with the upgrade command when every pool agent is stale (`allStaleLine`).
- An agent with an `upgrade_window` that is behind the router's engine takes no new lane (launch, claim, seed) and is upgraded by the router once it is idle inside its window (`upgradeInWindow`).
