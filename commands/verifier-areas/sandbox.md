---
user-invocable: false
install: internal
---
Sandboxes and remote execution. Each question needs a file:line answer from the changed code.

1. Is every sandbox created torn down on every exit (success, error, timeout, kill), and is the teardown safe to run twice?
2. Can concurrent creates exceed the declared sandbox budget or quota? Show the check and whether it is atomic with the create.
3. Does a transient provider or network failure leave a sandbox leaked or a lane terminal, rather than retried?
4. Are artifacts and results copied back before teardown, and does a failed copy keep the sandbox for salvage?
5. Is an action replayed after a crash (same id) safe: no second sandbox, no double charge?
