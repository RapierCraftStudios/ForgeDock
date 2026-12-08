# Typed reasons for every sandbox ending (#6662)

Context: after v1.80.0, 24 of 31 lane endings "without a result" carried no end reason (#6538 R5 unmet).

Decision:
- A router 404 on a sandbox status is recorded as `classifySandboxEnd({gone:true})` and its result is deferred as `sandbox.agent_restart`, the same typing `bin/pool/agent.mjs` gives a missing container.
- A pool-agent launch failure sets `rec.endReason` via `classifySandboxEnd({error})`.
- An ending that still has no reason says `no end reason reported by agent <name>` in the engine-error detail, so the agent that returns none can be found.
- Exit code 0 or 1 without a result stays an engine-error.
