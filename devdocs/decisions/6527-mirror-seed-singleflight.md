# 6527: shared, narrowed, capped dispatcher mirror seeding

Status: accepted.

## Problem
Every remote lane built its own `git bundle` over all ~2261 refs. A 35-lane wave serialised on the dispatcher CPU: 507 s to first sandbox against 19.7 s for one lane.

## Decision
- `bin/lean/mirror-bundle.mjs` shares one build among concurrent seeds with the same repo, agent tip-set, branch filter and local ref state (`sharedBundle`), and keeps the result 15 s for the rest of the wave.
- Seeds run behind a semaphore of 4 (`withSeedSlot`) so a wave does not flood the router and agent.
- `bin/lean/sandbox-remote.mjs` asks for only `main`, `staging` and the lane's base ref. With no filter, or no matching branch, every origin ref and tag is still shipped.

## Not done
`repo_source: auto` still prefers the dispatcher under a burst; the shared build and the cap remove the cost that motivated it.
