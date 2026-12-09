# Engine caps on what a model sees (#6734)

Principle: limits follow relevance, not token-saving numbers. A cap that stays is a **safety** ceiling (runaway cost or an API hard limit); when it truncates, the engine writes a `*_TRUNCATED` run-log event with byte counts. Tests may assert that a safety cap exists, never a prompt or context size.

| Cap | Where | Value now (was) | Origin | Truncates | Class |
|---|---|---|---|---|---|
| `DEFAULT_CONTEXT_BYTES` | `bin/lean/context.mjs` | 64 KB (6 KB) | #4275, #6736 | history items of the context pack, dropped whole | safety; items are ranked by relation to the issue first; `CONTEXT_PACK_TRUNCATED` |
| `FIX_PROMPT_MAX`, `FIX_CAPS` | `bin/lean/fixround.mjs` | 600k/200k/240k/80k/40k chars (60k/20k/24k/8k/1.5k) | #4363 | fix-session prompt: failure output, diff, contract, summary | safety; `FIX_PROMPT_TRUNCATED` |
| `NARROW_PROMPT_MAX`, `NARROW_CAPS` | `bin/lean/fixround.mjs` | 300k chars (12k) | #5348 | narrow fix prompt | safety; narrow by content, not size; `NARROW_BASELINE_TOKENS` removed (arbitrary) |
| `RESTART_DIFF_MAX_BYTES` | `bin/lean/prompts.mjs` | 400 KB (40 KB) | #4390 | diff hunks in a restart prompt (stat always kept) | safety |
| `REVIEW_DIFF_MAX_BYTES` | `bin/lean/prompts.mjs` | 400 KB (100 KB) | #4129, #5821 | reviewer diff; also the API-eligibility bound | safety; whole file diffs kept, contract deliverables first; `REVIEW_DIFF_TRUNCATED` |
| `boundDiff` stat / omitted list | `bin/lean/prompts.mjs` | 64 KB / 2000 files (8 KB / 300) | #4129 | stat text, omitted-file list | safety |
| `LOG_CAP` | `bin/lean/verify.mjs` | 400k chars (12k) | #4240 | failed-job and precheck log tails given to the builder | safety; `CI_LOG_TRUNCATED` |
| `VERIFY_TEXT_CAP` | `bin/lean/verify.mjs` | 60000 | #4270 | check-run text (GitHub limit 65535) | safety, unchanged |
| `EVIDENCE_CAP` | `bin/lean/lane-audit-llm.mjs` | 100k chars (6k) | #6079 | evidence bundle of the audit model | safety |
| issue body in `northstarPrompt` | `bin/lean/northstar.mjs` | 200k chars (8000) | north-star gate | issue text judged by the gate | safety |
| `BIND_MAX` | `bin/lean/design-gate.mjs` | 100k chars (4000) | #6335 | binding decisions and design spec shown to the builder (newest kept) | safety |
| `MAX_CONTRACT_CHARS`, `MAX_COMMENT_CHARS` | `conformance.mjs`, `render.mjs` | unchanged | | validation limit; GitHub comment limit | safety, unchanged |
| context link/ledger counts, `LINE_MAX` | `bin/lean/context.mjs` | unchanged | #4275 | number of ranked items, one-line width | relevance (ranked), covered by the 64 KB ceiling |
| prompt list/row caps (self-check 4000, `buildReads` 3000, branch stat 3000, `p.what` 300, path lists 12/6/8, enumerating lists 20-40, contract problems 20, finding detail 900, issue criteria 80/400, problems 60, uncited files 200, requirement quote 400, issue title 300, blocked reason 1000) | `bin/lean/prompts.mjs` | removed (was the numbers listed) | #4363, #4390, #5348 | rows and text of builder/fix/reviewer prompts | arbitrary: removed, the model sees every row |
| issue body 20000, comments 8000, contract 12000, builder result 6000, previous reply 20000, structure skeleton 30000, PR body 1500, prefilter issue body 12000, CI/precheck failure list 10, finding/problem/collision rows 30 (`cap()` and `.slice(0, N)` in prompt builders) | `bin/lean/prompts.mjs` | one `SECTION_MAX` 400000 chars; row lists uncapped (was the numbers listed) | #4129, #4363, #4901 | each section of the reviewer, prefilter, repair and fix prompts, and the failures and findings listed to the builder | arbitrary: removed (the reviewer saw the contract cut at 12000); `SECTION_MAX` is the safety ceiling (API request limit), `REVIEW_DIFF_TRUNCATED`-style reporting through `onTruncate` |
| contract / edit-file bodies in a repair prompt | `bin/lean/prompts.mjs` | 400000 chars (60000) | #4363 | contract text and file bodies | safety (API request limit) |
| `buildReadsOf`, blocked-ladder reason and work stat | `bin/lean/ceiling.mjs`, `bin/lean/blockladder.mjs` | removed (3000 / 1000 / 3000) | #5812 | planning reads and diff stat handed to the resumed builder | arbitrary: removed |
| issue bodies in the theme classifier | `bin/lean/issuewatch.mjs` | 20000 / 100000 chars (600 / 4000) | #5558 | issue text a classify call sees | safety |
| repo map file list | `bin/lean/lean.mjs` | 20000 files (400) | | `git ls-files` shown to the planner | safety |
| `DEFAULT_MAX_ROUNDS`, `max_rounds` bound 10 | `bin/lean/verify.mjs` | 2 default, 10 max, per-repo `max_rounds` | #4240 | builder resume rounds after a red check | safety; a bound on runaway cost, a repo raises it in forge.yaml; tests pin the default |
| `MAX_ATTEMPTS` | `bin/lean/issuewatch-decisions.mjs` | 3 | | retries of a failed judge call | safety |
| `ci.fix.max_rounds`, `orchestration.reresolve.max_rounds` | `release-fixloop.mjs`, `bin/engine/resolve.mjs` | 1 / unset | | release fix rounds, re-resolve rounds | safety; policy-configured |
| verifier `maxTurns` / `maxMs` | `bin/lean/verifier.mjs` | min(40, 10 + kb/4) turns, 15 min | | verifier session length, scaled by diff size | relevance (scaled by the diff) with a safety ceiling |
| `.slice(0, N)` of messages, errors, log lines, comment text | `lean.mjs`, `orchestrate.mjs`, `admit.mjs`, `prefilter.mjs`, `northstar.mjs` (display), `render.mjs`, `preflight-log.mjs` and similar | 120 to 1500 | | run-log fields, GitHub comment text, anomaly lines; not model input | safety (display, bounded log and comment size), unchanged |
| `.slice(0, N)` in `bin/engine`, `bin/stats` | `events.mjs`, `telemetry.mjs`, `render.mjs`, `phases.mjs` | 200 / 500 | | telemetry labels and display text, never model input | safety (display), unchanged |
