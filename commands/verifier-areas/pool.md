---
user-invocable: false
install: internal
---
Worker pool, remote hosts and containers. Each question needs a file:line answer from the changed code.

1. Does every container, volume, worktree or host slot acquired have a cleanup on every exit, including error and kill?
2. Can placement or scale-out exceed the pool's declared capacity or disk budget? Show the check and whether it is atomic with the claim.
3. When a host becomes unreachable or a call fails transiently, are its lanes rerouted or retried, not all failed?
4. Is each health, warm or sweep action idempotent when repeated or run concurrently by two agents?
5. Can a sweep or garbage collection delete a resource that a running lane still uses?
