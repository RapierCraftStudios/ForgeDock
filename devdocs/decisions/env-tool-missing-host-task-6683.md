# env.tool_missing routes to host-task, never needs-human (#6683)

Context: `routeEscalation` (bin/lean/escalation-route.mjs) let `env.tool_missing` fall through to `needs-human` with no owner, a recurrence of #6571.

Decision:
- `env.tool_missing` joins `HOST_CODES`, so it routes to `host-task` like `env.capability_remote` and `env.capability_docker`: it is an engine/placement defect, not an owner action.
- Genuine human blocks (`builder.blocked`, `ci.red`, `engine.error`, unknown codes) stay `needs-human`.
- The first-lane no-label rule for `ENV_ENGINE_OWNED_CODES` in bin/lean/lean.mjs is unchanged.
