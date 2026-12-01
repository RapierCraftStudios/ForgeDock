# In-session precheck self-check (#6403)

Decision: builders run `forgedock check precheck` before reporting done. It resolves the pre-PR command set with the engine's own code
(check-plan.json, changed files, test map, CI-derived jobs via `deriveCiPrecheck`, `planPrecheck`, `runChecks`, same failure
classification), so the self-check and the engine precheck cannot disagree. The engine writes the required-check lookups into
check-plan.json (`ci`) so the CLI derives the same CI jobs without gh.

Evidence: first rework trigger was precheck in 21 of 30 lanes of the 1.75.0 batch; 60 fix attempts cost $11.78 (66% of rework).

Mechanics: the run appends `PRECHECK_SELFCHECK` (ran, failing_commands, tree fingerprint) to `.forge-lean/preflight-events.jsonl`;
RUN_TERMINAL and MERGE_LEDGER carry `precheck_preflight_ran/clean`. At hand-off, unless a builder self-check was clean on the same
tree fingerprint, the engine runs it once (under a heavy slot) and resumes the builder with the exact output before its own
authoritative precheck.
