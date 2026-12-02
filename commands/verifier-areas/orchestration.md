---
user-invocable: false
install: internal
---
Orchestration, scheduling and admission. Each question needs a file:line answer from the changed code.

1. Does every lease, slot, lock or reservation acquired have a release on every exit: success, thrown error, early return, timeout and process kill? Name the release line for each acquire.
2. Can admission ever exceed the declared capacity (limit, cap, concurrency)? Show the check and whether it and the acquire are one atomic step; two concurrent callers must not both pass.
3. After a restart or a transient `gh`, git or network failure, do N lanes become N terminal errors? Show the retry or park path that keeps them non-terminal.
4. Is each state transition idempotent under replay (same event twice, resume after crash mid-transition)? Show what a second run does.
5. Can a stale lease holder (expired, dead pid, other host) still write state after its lease was taken over?
6. Does a new wait or loop have a bound and a cancel path?
